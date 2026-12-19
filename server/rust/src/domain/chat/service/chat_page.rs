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
use serde::Deserialize;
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

    fn bounds(&self) -> (u64, i64) {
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
fn page(items: Vec<Value>, total: u64, offset: u64) -> Value {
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
        let (mut records, total) = if q.admin_service_only && filter == "service" {
            if !admin(self.profile) {
                return Err(StatusCode::FORBIDDEN);
            }
            self.support_page(&q, owner, offset, limit)
                .await
                .map_err(|_| STORAGE)?
        } else {
            let mut criteria = doc! {"ownerUserId":owner};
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
            let records = chats
                .find(criteria.clone())
                .sort(q.order())
                .skip(offset)
                .limit(limit)
                .await
                .map_err(|_| STORAGE)?
                .try_collect::<Vec<_>>()
                .await
                .map_err(|_| STORAGE)?;
            let total = page_total(&chats, criteria, offset, limit, records.len())
                .await
                .map_err(|_| STORAGE)?;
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
        Ok(result(items, total))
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
        let criteria = doc! {"userId":{"$in":ids}};
        let mut rows = users
            .find(criteria.clone())
            .sort(doc! {"userId":1})
            .projection(doc! {"userId":1,"name":1,"initials":1,"gender":1,"images":1})
            .skip(offset)
            .limit(limit)
            .await
            .map_err(|_| STORAGE)?;
        let mut items = Vec::new();
        while let Some(row) = rows.try_next().await.map_err(|_| STORAGE)? {
            items.push(mapper::member(&row, status))
        }
        let total = page_total(&users, criteria, offset, limit, items.len())
            .await
            .map_err(|_| STORAGE)?;
        Ok(page(items, total, offset))
    }
}
