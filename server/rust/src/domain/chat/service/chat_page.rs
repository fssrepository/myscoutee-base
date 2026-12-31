use super::chat::{Chats, admin};
use crate::{
    common::{distinct_ids, iso, page_total, parse_instant, sortable_date},
    domain::chat::{
        Chat,
        mapper::chat::{self as mapper, text},
    },
};
use axum::http::StatusCode;
use futures_util::{TryStreamExt, future::BoxFuture};
use mongodb::{
    Database,
    bson::{Document, doc},
    error,
};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use time::OffsetDateTime;

const STORAGE: StatusCode = StatusCode::SERVICE_UNAVAILABLE;

pub type Members = for<'a> fn(
    &'a Database,
    &'a Chat,
    &'a str,
    u64,
    i64,
) -> BoxFuture<'a, error::Result<Option<MemberPage>>>;
pub struct MemberPage {
    pub ids: Vec<String>,
    pub total: u64,
}

#[derive(Default, Deserialize, Serialize)]
pub(super) struct Cursor {
    pub id: String,
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub at: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub unread: Option<i32>,
}

impl Cursor {
    pub(super) fn read(raw: &str) -> Option<Self> {
        if !raw.starts_with('{') {
            return None;
        }
        serde_json::from_str::<Self>(raw)
            .ok()
            .filter(|v| !v.id.is_empty())
    }

    pub(super) fn encode(&self) -> String {
        serde_json::to_string(self).expect("chat cursor contains only strings and numbers")
    }

    fn rooms(&self, order: &Document) -> Document {
        let relevance = order.contains_key("unread");
        let dir = order
            .get_i32(if relevance { "unread" } else { "dateIso" })
            .unwrap_or(-1);
        let op = if dir == 1 { "$gt" } else { "$lt" };
        if !relevance {
            return doc! {"$or":[{"dateIso":{op:&self.at}},{"dateIso":&self.at,"id":{"$gt":&self.id}}]};
        }
        let mut rows = vec![
            doc! {"unread":self.unread,"dateIso":{"$lt":&self.at}},
            doc! {"unread":self.unread,"dateIso":&self.at,"id":{"$gt":&self.id}},
        ];
        if let Some(n) = self.unread {
            rows.push(doc! {"unread":{op:n}});
            if dir == -1 {
                rows.push(doc! {"unread":null});
            }
        } else if dir == 1 {
            rows.push(doc! {"unread":{"$ne":null}});
        }
        doc! {"$or":rows}
    }
}

async fn find_page<T: serde::de::DeserializeOwned + Send + Sync>(
    rows: &mongodb::Collection<T>,
    criteria: Document,
    after: Option<Document>,
    sort: Document,
    offset: u64,
    limit: i64,
    projection: Option<Document>,
) -> error::Result<(Vec<T>, u64, bool)> {
    let seek = after.is_some();
    let window = match after {
        Some(next) => doc! {"$and":[&criteria,next]},
        None => criteria.clone(),
    };
    let mut query = rows
        .find(window)
        .sort(sort)
        .skip(offset)
        .limit(limit + i64::from(seek));
    if let Some(fields) = projection {
        query = query.projection(fields);
    }
    let mut items = query.await?.try_collect::<Vec<_>>().await?;
    let total = if seek {
        rows.count_documents(criteria).await?
    } else {
        page_total(rows, criteria, offset, limit, items.len()).await?
    };
    let more = if seek {
        items.len() > limit as usize
    } else {
        !items.is_empty() && offset + (items.len() as u64) < total
    };
    items.truncate(limit as usize);
    Ok((items, total, more))
}

#[derive(Default, Deserialize)]
#[serde(default, rename_all = "camelCase")]
pub struct PageQuery {
    pub user_id: Option<String>,
    context_filter: String,
    sort: String,
    sort_direction: String,
    secondary_filter: String,
    cursor: String,
    range_start_iso: String,
    range_end_iso: String,
    support_case_filter: String,
    pub limit: i32,
    admin_service_only: bool,
    pending_only: bool,
}

impl PageQuery {
    pub(crate) fn integration(context_filter: String, cursor: String, limit: i32) -> Self {
        Self {
            context_filter,
            cursor,
            limit,
            sort: "recent".into(),
            ..Default::default()
        }
    }

    pub(super) fn bounds(&self) -> (u64, i64) {
        let limit = if self.limit <= 0 {
            10
        } else {
            self.limit.min(100)
        };
        (
            self.cursor.trim().parse::<i32>().unwrap_or_default().max(0) as u64,
            limit as i64,
        )
    }
    fn order(&self) -> Document {
        let dir = if self.sort_direction.trim().eq_ignore_ascii_case("asc") {
            1
        } else {
            -1
        };
        if self.sort.trim().eq_ignore_ascii_case("relevance")
            || self
                .secondary_filter
                .trim()
                .eq_ignore_ascii_case("relevant")
        {
            doc! {"unread":dir,"dateIso":-1,"id":1}
        } else {
            doc! {"dateIso":dir,"id":1}
        }
    }
    fn dates(&self, admin: bool) -> Document {
        let mut range = Document::new();
        for (op, raw) in [
            ("$gte", &self.range_start_iso),
            ("$lte", &self.range_end_iso),
        ] {
            let value = raw.trim();
            if value.is_empty() {
                continue;
            }
            if admin {
                let ms = sortable_date(value);
                if ms == 0 && parse_instant(value).is_none() {
                    continue;
                }
                if let Ok(date) = OffsetDateTime::from_unix_timestamp_nanos(ms as i128 * 1_000_000)
                {
                    range.insert(op, iso(date));
                }
            } else {
                range.insert(op, value);
            }
        }
        range
    }
}
pub(super) fn page(items: Vec<Value>, total: u64, offset: u64) -> Value {
    let end = offset + items.len() as u64;
    let next = (end < total && !items.is_empty()).then(|| end.to_string());
    json!({"items":items,"total":total.min(i32::MAX as u64),"nextCursor":next})
}

impl Chats<'_> {
    pub async fn page(&self, q: PageQuery) -> Result<Value, StatusCode> {
        let owner = text(self.profile, "userId");
        let menu = self.menu(self.profile);
        let (offset, limit) = q.bounds();
        let result = |items, total| {
            let mut out = page(items, total, offset);
            out["chats"] = menu["chats"].clone();
            out["chatCounters"] = menu["chat"].clone();
            out
        };
        let (start, end) = (
            sortable_date(&q.range_start_iso),
            sortable_date(&q.range_end_iso),
        );
        if owner.is_empty() || start != 0 && end != 0 && start > end {
            return Ok(result(vec![], 0));
        }
        let filter = q.context_filter.trim();
        let admin_page = q.admin_service_only && filter == "service";
        let mut next = None;
        let (mut records, total) = if admin_page {
            if !admin(self.profile) {
                return Err(StatusCode::FORBIDDEN);
            }
            self.support_page(&q, owner, offset, limit)
                .await
                .map_err(|_| STORAGE)?
        } else {
            let mut criteria = doc! {"ownerUserId":owner, "archivedAtIso":null};
            if filter == "contacts" {
                criteria.insert("channelType", "contact");
            } else if filter == "appSupport"
                || filter == "service" && self.presentation.channels.is_empty()
            {
                criteria.insert("channelType", doc! {"$in":["appSupport","supportCase"]});
            } else if let Some((_, channel)) = self
                .presentation
                .channels
                .iter()
                .find(|(k, _)| *k == filter)
            {
                criteria.insert("channelType", *channel);
            }
            let dates = q.dates(false);
            if !dates.is_empty() {
                criteria.insert("dateIso", dates);
            }
            let chats = self.db.collection::<Chat>(Chat::COLLECTION);
            let order = q.order();
            let after = Cursor::read(&q.cursor)
                .filter(|c| !c.at.is_empty())
                .map(|c| c.rooms(&order));
            let (records, total, more) =
                find_page(&chats, criteria, after, order, offset, limit, None)
                    .await
                    .map_err(|_| STORAGE)?;
            if more && let Some(last) = records.last() {
                next = Some(
                    Cursor {
                        id: last.chat_id.clone(),
                        at: last.date_iso.clone(),
                        unread: last.unread,
                    }
                    .encode(),
                );
            }
            (records, total)
        };
        // Resolve current event membership before fetching the page's profile summaries.
        let mut details = match self.presentation.present_page {
            Some(present) if !records.is_empty() => {
                present(self.db, &mut records).await.map_err(|_| STORAGE)?
            }
            _ => Default::default(),
        };
        let users = self
            .profiles(
                records
                    .iter()
                    .flat_map(|c| c.member_ids.iter().map(String::as_str))
                    .collect(),
            )
            .await?;
        let items = records
            .iter()
            .map(|c| {
                let mut item = mapper::chat(c, &users, self.presentation.counters.is_some());
                if let Some(detail) = details.remove(&c.chat_id) {
                    item["metrics"] = detail.metrics;
                    item["navigationContext"] = detail.navigation_context;
                }
                item
            })
            .collect();
        let mut out = result(items, total);
        if !admin_page {
            out["nextCursor"] = json!(next);
        }
        Ok(out)
    }

    async fn support_page(
        &self,
        q: &PageQuery,
        owner: &str,
        offset: u64,
        limit: i64,
    ) -> error::Result<(Vec<Chat>, u64)> {
        // Select the viewer's copy before filtering status, so stale copies cannot re-open a case.
        let mut pipeline = vec![
            doc! {"$match":{"channelType":{"$in":["appSupport","supportCase"]},"supportCase.status":{"$exists":true},"id":{"$type":"string","$ne":""},"supportBaseGroupId":self.profile.get_str("workspaceGroupId").ok()}},
            doc! {"$addFields":{"_supportViewerCopy":{"$cond":[{"$eq":["$ownerUserId",owner]},1,0]}}},
            doc! {"$sort":{"_supportViewerCopy":-1,"dateIso":-1,"_id":1}},
            doc! {"$group":{"_id":"$id","selected":{"$first":"$$ROOT"}}},
            doc! {"$replaceRoot":{"newRoot":"$selected"}},
        ];
        let mut criteria = Document::new();
        let status = q.support_case_filter.trim().to_ascii_lowercase();
        if matches!(
            status.as_str(),
            "pending" | "warned" | "picked" | "solved" | "blocked"
        ) {
            criteria.insert("supportCase.status", status);
        }
        let dates = q.dates(true);
        if !dates.is_empty() {
            criteria.insert("dateIso", dates);
        }
        if !criteria.is_empty() {
            pipeline.push(doc! {"$match":criteria})
        }
        pipeline.push(doc!{"$facet":{"metadata":[{"$count":"total"}],"items":[{"$sort":q.order()},{"$skip":offset as i64},{"$limit":limit}]}});
        #[derive(Deserialize)]
        struct Meta {
            total: u64,
        }
        #[derive(Deserialize)]
        struct Facet {
            metadata: Vec<Meta>,
            items: Vec<Chat>,
        }
        let mut rows = self
            .db
            .collection::<Chat>(Chat::COLLECTION)
            .aggregate(pipeline)
            .with_type::<Facet>()
            .await?;
        Ok(match rows.try_next().await? {
            Some(row) => (row.items, row.metadata.first().map_or(0, |m| m.total)),
            None => (vec![], 0),
        })
    }

    pub async fn members(&self, id: &str, q: PageQuery) -> Result<Value, StatusCode> {
        let snap = self.require(id).await?;
        let (offset, limit) = q.bounds();
        let status = if q.pending_only {
            "pending"
        } else {
            "accepted"
        };
        if let Some(find) = self.presentation.member_page
            && let Some(members) = find(self.db, snap.chat(), status, offset, limit)
                .await
                .map_err(|_| STORAGE)?
        {
            let users = self
                .profiles(members.ids.iter().map(String::as_str).collect())
                .await?;
            let items = members
                .ids
                .iter()
                .filter_map(|id| users.get(id))
                .map(|u| mapper::member(u, status))
                .collect();
            return Ok(page(items, members.total, offset));
        }
        let ids = distinct_ids(snap.chat().member_ids.iter().map(String::as_str));
        if q.pending_only || ids.is_empty() {
            return Ok(page(vec![], 0, offset));
        }
        let users = self.db.collection::<Document>("users");
        let hidden = crate::domain::accounts::profile_strings(&snap.actor, "blockedUserIds");
        let criteria = doc! {"userId":{"$in":ids,"$nin":hidden},"blockedUserIds":{"$ne":text(&snap.actor,"userId")}};
        let after = Cursor::read(&q.cursor).map(|c| doc! {"userId":{"$gt":c.id}});
        let fields = doc! {"userId":1,"name":1,"initials":1,"gender":1,"images":1};
        let (rows, total, more) = find_page(
            &users,
            criteria,
            after,
            doc! {"userId":1},
            offset,
            limit,
            Some(fields),
        )
        .await
        .map_err(|_| STORAGE)?;
        let items = rows.iter().map(|row| mapper::member(row, status)).collect();
        let mut out = page(items, total, offset);
        out["nextCursor"] = json!(rows.last().filter(|_| more).map(|last| {
            Cursor {
                id: text(last, "userId").to_string(),
                ..Default::default()
            }
            .encode()
        }));
        Ok(out)
    }
}
