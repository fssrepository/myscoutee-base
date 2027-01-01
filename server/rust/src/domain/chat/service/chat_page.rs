use super::chat::{Chats, admin};
use crate::{
    common::{distinct_ids, iso, page_total, parse_instant, sortable_date, sortable_instant},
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
    #[serde(default, deserialize_with = "crate::common::null_default", skip_serializing_if = "String::is_empty")]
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

fn page_flag<'de, D: serde::Deserializer<'de>>(input: D) -> Result<bool, D::Error> {
    let v = Value::deserialize(input)?;
    if let Some(flag) = v.as_bool() {
        return Ok(flag);
    }
    match v.as_str() {
        Some("1" | "t" | "T" | "true" | "TRUE" | "True") => Ok(true),
        Some("" | "0" | "f" | "F" | "false" | "FALSE" | "False") => Ok(false),
        _ => Err(serde::de::Error::custom("invalid chat page flag")),
    }
}

fn page_limit<'de, D: serde::Deserializer<'de>>(input: D) -> Result<i32, D::Error> {
    match Value::deserialize(input)? {
        Value::String(s) if s.is_empty() => Ok(0),
        Value::String(s) => s.parse().map_err(serde::de::Error::custom),
        other => serde_json::from_value(other).map_err(serde::de::Error::custom),
    }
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
    #[serde(deserialize_with = "page_limit")]
    pub limit: i32,
    #[serde(deserialize_with = "page_flag")]
    admin_service_only: bool,
    #[serde(deserialize_with = "page_flag")]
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
                let Some(date) = sortable_instant(value) else { continue };
                if date.unix_timestamp() == 0 && date.millisecond() == 0 && parse_instant(value).is_none() {
                    continue;
                }
                // Support timestamps are stored with millisecond precision.
                let date = date.replace_millisecond(date.millisecond()).expect("valid millisecond");
                range.insert(op, iso(date));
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
        let mut seek = false;
        let (mut records, total) = if admin_page {
            if !admin(self.profile) {
                return Err(StatusCode::FORBIDDEN);
            }
            self.support_page(&q, owner, offset, limit)
                .await
                .map_err(|_| STORAGE)?
        } else {
            let mut criteria = doc! {"ownerUserId":owner, "archivedAtIso":null};
            let mut channels = Vec::new();
            for key in filter.split(',') {
                match key {
                    "contacts" => channels.push("contact"),
                    "appSupport" => channels.extend(["appSupport", "supportCase"]),
                    "service" if self.presentation.channels.is_empty() => {
                        channels.extend(["appSupport", "supportCase"]);
                    }
                    _ => {
                        if let Some((_, channel)) = self.presentation.channels.iter().find(|(k, _)| *k == key) {
                            channels.push(*channel);
                        }
                    }
                }
            }
            if channels.len() == 1 {
                criteria.insert("channelType", channels[0]);
            } else if !channels.is_empty() {
                criteria.insert("channelType", doc! {"$in":channels});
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
            seek = after.is_some();
            let (records, total, more) =
                find_page(&chats, criteria, after, order, offset, limit, None)
                    .await
                    .map_err(|_| STORAGE)?;
            if more && let Some(last) = records.last().filter(|row| !row.date_iso.is_empty()) {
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
            .access_profiles(
                records
                    .iter()
                    .flat_map(|c| c.member_ids.iter().map(String::as_str).chain([c.last_sender_id.as_str(), c.last_subject_user_id.as_str()]))
                    .collect(),
            )
            .await?;
        let items = records
            .iter()
            .map(|c| {
                let mut item = Self::visible_chat(c, &users, self.profile, self.presentation.counters.is_some());
                if let Some(detail) = details.remove(&c.chat_id) {
                    item["metrics"] = detail.metrics;
                    item["navigationContext"] = detail.navigation_context;
                }
                item
            })
            .collect();
        let mut out = result(items, total);
        if next.is_some() || seek {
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
        let fields = doc! {"_id":0,"userId":1,"name":1,"initials":1,"gender":1,"images":1};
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

#[cfg(test)]
mod tests {
    use super::*;
    use super::super::{chat::PageDetails, test_support::chats};
    use crate::{common::redis::Client, mongo_test::{Mongo, cursor}};
    use std::collections::HashMap;

    fn query(filter: &str, cursor: &str, limit: i32) -> PageQuery {
        PageQuery::integration(filter.into(), cursor.into(), limit)
    }

    fn failure() -> Document {
        doc! {"ok":0, "code":2, "errmsg":"offline"}
    }

    #[test]
    fn chat_query_accepts_go_booleans_and_empty_limits_but_rejects_malformed_filters() {
        use axum::extract::Query;
        let parse = |q: &str| Query::<PageQuery>::try_from_uri(&format!("/?{q}").parse().unwrap());
        for flag in ["1", "t", "T", "true", "TRUE", "True"] {
            let Query(q) = parse(&format!("pendingOnly={flag}&adminServiceOnly={flag}&limit=2")).unwrap();
            assert!(q.pending_only && q.admin_service_only);
            assert_eq!(q.limit, 2);
        }
        for flag in ["", "0", "f", "F", "false", "FALSE", "False"] {
            let Query(q) = parse(&format!("pendingOnly={flag}&adminServiceOnly={flag}&limit=")).unwrap();
            assert!(!q.pending_only && !q.admin_service_only);
            assert_eq!(q.bounds(), (0, 10));
        }
        for q in ["pendingOnly=invalid", "adminServiceOnly=yes", "limit=1.5", "limit=2147483648"] {
            assert!(parse(q).is_err(), "{q}");
        }
        let q: PageQuery = serde_json::from_value(json!({"limit":5,"pendingOnly":true})).unwrap();
        assert_eq!(q.limit, 5);
        assert!(q.pending_only);
    }

    #[test]
    fn support_dates_preserve_explicit_epoch_and_truncate_fractions() {
        let q = PageQuery {
            range_start_iso: "1970-01-01T00:00:00Z".into(),
            range_end_iso: "2026-03-01T01:00:00.123456+01:00".into(),
            ..Default::default()
        };
        assert_eq!(q.dates(true), doc! {"$gte":"1970-01-01T00:00:00Z","$lte":"2026-03-01T00:00:00.123Z"});
        let q = PageQuery { range_start_iso:"1970-01-01T00:00:00.001".into(), ..q };
        assert_eq!(q.dates(true).get_str("$gte"), Ok("1970-01-01T00:00:00.001Z"));
        let q = PageQuery { range_start_iso:"1970-01-01".into(), range_end_iso:"invalid".into(), ..q };
        assert!(q.dates(true).is_empty());
    }

    fn room() -> Document {
        cursor("chats", vec![doc! {"id":"r","ownerUserId":"me","memberIds":[" me ", "b","b","", "c","z"]}])
    }

    #[tokio::test]
    async fn member_cursor_keeps_visibility_and_total_on_the_full_roster() {
        let redis = Client::new("127.0.0.1:0").unwrap();
        let owner = doc! {"userId":"me","blockedUserIds":[" z "]};
        let mongo = Mongo::new(vec![
            room(), cursor("users", vec![doc! {"userId":"b","name":" 🌍 Bob Jones ","gender":" WOMAN ",
                "images":[null," ", " image "]}, doc! {"userId":"c"}]),
            cursor("users", vec![doc! {"n":3}]), room(), cursor("users",vec![doc! {"userId":"c"}]),
            room(), failure(),
        ]).await;
        let service = chats(&mongo, &owner, &redis);
        let q = query("", r#"{"id":"a"}"#, 1);
        let result = service.members("r", q).await.unwrap();
        assert_eq!(result, json!({"items":[{"id":"b","name":"🌍 Bob Jones","gender":"woman","initials":"🌍B",
            "imageUrl":"image","status":"accepted"}],"total":3,"nextCursor":r#"{"id":"b"}"#}));
        let result = service.members("r", Default::default()).await.unwrap();
        assert_eq!(result["items"][0]["initials"], "C");
        assert!(result["nextCursor"].is_null());
        assert_eq!(service.members("r",Default::default()).await, Err(STORAGE));
        let cmds = mongo.commands();
        let filter = doc! {"userId":{"$in":["me","b","c","z"],"$nin":["z"]},"blockedUserIds":{"$ne":"me"}};
        assert_eq!(cmds[1].get_document("filter").unwrap(), &doc! {"$and":[&filter,{"userId":{"$gt":"a"}}]});
        assert_eq!(cmds[1].get_document("projection").unwrap().get_i32("_id"), Ok(0));
        assert_eq!(cmds[1].get_i64("limit"), Ok(2));
        assert_eq!(cmds[2].get_array("pipeline").unwrap()[0].as_document().unwrap(), &doc! {"$match":filter});
    }

    #[tokio::test]
    async fn member_extensions_resolve_only_selected_profiles_and_propagate_failures() {
        let redis = Client::new("127.0.0.1:0").unwrap();
        let owner = doc! {"userId":"me"};
        let empty = cursor("chats", vec![doc! {"id":"r","ownerUserId":"me"}]);
        let mongo = Mongo::new(vec![
            empty, room(), room(), room(), cursor("users",vec![doc! {"userId":"b","initials":"B"}]),
            room(), failure(), room(),
        ]).await;
        let mut service = chats(&mongo, &owner, &redis);
        let pending = || PageQuery { pending_only:true, ..Default::default() };
        for q in [PageQuery::default(), pending()] {
            assert_eq!(service.members("r",q).await.unwrap()["total"], 0);
        }
        service.presentation.member_page = Some(|_,_,_,_,_| Box::pin(async {Ok(None)}));
        assert_eq!(service.members("r",pending()).await.unwrap()["total"], 0);
        service.presentation.member_page = Some(|_,_,state,offset,limit| Box::pin(async move {
            assert_eq!((state,offset,limit), ("pending",0,10));
            Ok(Some(MemberPage {ids:vec!["b".into(),"missing".into()],total:2}))
        }));
        let result = service.members("r",pending()).await.unwrap();
        assert_eq!(result["items"][0]["status"], "pending");
        assert_eq!(result["items"].as_array().unwrap().len(), 1);
        assert_eq!(result["nextCursor"], "1");
        assert_eq!(service.members("r",pending()).await, Err(STORAGE));
        service.presentation.member_page = Some(|_,_,_,_,_| Box::pin(async {Err(error::Error::custom("read"))}));
        assert_eq!(service.members("r",pending()).await, Err(STORAGE));
        let commands = mongo.commands();
        assert_eq!(commands[4].get_document("filter").unwrap(), &doc! {"userId":{"$in":["b","missing"]}});
    }

    #[tokio::test]
    async fn combined_filters_keep_owner_sort_and_projection() {
        let owner = doc! {"userId":"me"};
        let redis = Client::new("127.0.0.1:0").unwrap();
        let mongo = Mongo::new(vec![
            cursor("chats", vec![doc! {"id":"a","memberIds":["friend"]}]),
            cursor("users", vec![doc! {"userId":"friend", "name":"Ada"}]),
            cursor("chats", vec![]), cursor("chats", vec![]), cursor("chats", vec![]),
        ]).await;
        let mut service = chats(&mongo, &owner, &redis);
        service.presentation.channels = &[("events", "mainEvent")];
        service.presentation.present_page = Some(|_, rooms| Box::pin(async move {
            assert_eq!(rooms.len(), 1);
            Ok(HashMap::from([(rooms[0].chat_id.clone(), PageDetails {
                metrics: json!({"members":7}), navigation_context: json!("group"),
            })]))
        }));
        let q = PageQuery {
            sort: " Relevance ".into(), sort_direction: "ASC".into(),
            range_start_iso: " 2026-03-01 ".into(), range_end_iso: "2026-04-01".into(),
            ..query(" contacts,appSupport,unknown,events,service ", " 2 ", 110)
        };
        let result = service.page(q).await.unwrap();
        assert_eq!(result["total"], 3);
        assert!(result["nextCursor"].is_null());
        let item = &result["items"][0];
        assert_eq!(item["members"][0]["name"], "Ada");
        assert_eq!(item["metrics"]["members"], 7);
        assert_eq!(item["navigationContext"], "group");
        service.page(query("contacts", "2147483648", -1)).await.unwrap();
        service.page(query("all", "-2", 0)).await.unwrap();
        service.presentation.channels = &[];
        service.page(query("service", "garbage", 10)).await.unwrap();
        let cmds = mongo.commands();
        assert_eq!(cmds[0].get_document("filter").unwrap(), &doc! {
            "ownerUserId":"me","archivedAtIso":null,
            "channelType":{"$in":["contact","appSupport","supportCase","mainEvent"]},
            "dateIso":{"$gte":"2026-03-01","$lte":"2026-04-01"}
        });
        assert_eq!(cmds[0].get_document("sort").unwrap(), &doc! {"unread":1,"dateIso":-1,"id":1});
        assert_eq!(cmds[0].get_i64("skip"), Ok(2));
        assert_eq!(cmds[0].get_i64("limit"), Ok(100));
        assert_eq!(cmds[2].get_document("filter").unwrap().get_str("channelType"), Ok("contact"));
        assert_eq!(cmds[2].get_i64("limit"), Ok(10));
        assert!(!cmds[3].get_document("filter").unwrap().contains_key("channelType"));
        assert_eq!(cmds[4].get_document("filter").unwrap().get_document("channelType").unwrap(),
            &doc! {"$in":["appSupport","supportCase"]});
    }

    #[tokio::test]
    async fn cursor_only_advances_by_date_or_first_page_offset() {
        let redis = Client::new("127.0.0.1:0").unwrap();
        let owner = doc! {"userId":"me"};
        let anchor = r#"{"id":"a","at":"when","unread":2}"#;
        for (start, date, expected) in [
            ("", "when", json!(anchor)), (anchor, "when", json!(anchor)),
            ("", "", json!("1")), (anchor, "", Value::Null),
        ] {
            let mut rows = vec![doc! {"id":"a","dateIso":date,"unread":2}];
            if !start.is_empty() { rows.push(doc! {"id":"b"}); }
            let mongo = Mongo::new(vec![
                cursor("chats", rows), cursor("chats", vec![doc! {"n":i64::MAX}]),
            ]).await;
            let result = chats(&mongo, &owner, &redis).page(query("contacts", start, 1)).await.unwrap();
            assert_eq!(result["nextCursor"], expected);
            assert_eq!(result["total"], i32::MAX);
            assert_eq!(result["items"].as_array().unwrap().len(), 1);
            let cmds = mongo.commands();
            assert_eq!(cmds[0].get_i64("limit").unwrap(), if start.is_empty() {1} else {2});
            assert_eq!(cmds[1].get_str("aggregate"), Ok("chats"));
        }
    }

    #[test]
    fn cursor_validates_values_and_handles_missing_unread_in_both_directions() {
        let member = Cursor::read(r#"{"id":"0","at":null,"unread":null}"#).unwrap();
        assert_eq!(member.encode(), r#"{"id":"0"}"#);
        for raw in ["{", "malformed", r#"{"id":""}"#, r#"{"id":"a"}{}"#,
            r#"{"id":"a","unread":1.0}"#, r#"{"id":"a","unread":1e0}"#, r#"{"id":"a","unread":2147483648}"#] {
            assert!(Cursor::read(raw).is_none());
        }
        let mut c = Cursor::read(r#"{"id":"id","at":"date"}"#).unwrap();
        for dir in [1, -1] {
            let op = if dir == 1 { "$gt" } else { "$lt" };
            assert_eq!(c.rooms(&doc! {"dateIso":dir}),
                doc! {"$or":[{"dateIso":{op:"date"}},{"dateIso":"date","id":{"$gt":"id"}}]});
            for unread in [None, Some(2)] {
                c.unread = unread;
                let q = PageQuery {
                    secondary_filter: "RELEVANT".into(),
                    sort_direction: if dir == 1 { "asc".into() } else { "".into() },
                    ..Default::default()
                };
                let filter = c.rooms(&q.order());
                let rows = filter.get_array("$or").unwrap();
                assert_eq!(rows[1].as_document().unwrap(), &doc! {"unread":unread,"dateIso":"date","id":{"$gt":"id"}});
                match unread {
                    Some(n) => {
                        assert_eq!(rows[2].as_document().unwrap(), &doc! {"unread":{op:n}});
                        if dir < 0 { assert_eq!(rows[3].as_document().unwrap(), &doc! {"unread":null}); }
                    }
                    None if dir > 0 => assert_eq!(rows[2].as_document().unwrap(), &doc! {"unread":{"$ne":null}}),
                    None => assert_eq!(rows.len(), 2),
                }
            }
        }
    }

    #[tokio::test]
    async fn support_filter_follows_workspace_and_viewer_copy_selection() {
        let redis = Client::new("127.0.0.1:0").unwrap();
        let owner = doc! {"userId":"me","workspaceGroupId":"team","hostTier":"admin"};
        let mongo = Mongo::new(vec![
            cursor("chats", vec![doc! {"metadata":[{"total":5}],"items":[{"id":"a"}]}]),
            cursor("chats", vec![doc! {"metadata":[],"items":[]}]),
            cursor("chats", vec![]), failure(),
        ]).await;
        let service = chats(&mongo, &owner, &redis);
        let admin = || PageQuery { admin_service_only:true, ..query("service", "", 1) };
        let q = PageQuery {
            range_start_iso: "2026-03-01T01:00:00+01:00".into(), range_end_iso:"invalid".into(),
            support_case_filter:" Solved ".into(), ..admin()
        };
        let result = service.page(q).await.unwrap();
        assert_eq!(result["nextCursor"], "1");
        assert_eq!(result["total"], 5);
        for _ in 0..2 {
            assert_eq!(service.page(admin()).await.unwrap()["total"], 0);
        }
        assert_eq!(service.page(admin()).await, Err(STORAGE));
        let cmds = mongo.commands();
        let stages = cmds[0].get_array("pipeline").unwrap();
        assert_eq!(stages[0].as_document().unwrap().get_document("$match").unwrap().get_str("supportBaseGroupId"), Ok("team"));
        assert!(stages[3].as_document().unwrap().contains_key("$group"));
        assert_eq!(stages[5].as_document().unwrap(), &doc! {"$match":{
            "supportCase.status":"solved","dateIso":{"$gte":"2026-03-01T00:00:00Z"}
        }});
        assert_eq!(cmds[1].get_array("pipeline").unwrap().len(), 6);
    }

    #[tokio::test]
    async fn reversed_dates_and_forbidden_support_skip_storage_and_failures_return_unavailable() {
        let redis = Client::new("127.0.0.1:0").unwrap();
        let owner = doc! {"userId":"me"};
        let mongo = Mongo::new(vec![failure(), cursor("chats", vec![doc! {"id":"a","memberIds":["a"]}]), failure(),
            cursor("chats", vec![doc! {"id":"a"}])]).await;
        let mut service = chats(&mongo, &owner, &redis);
        let q = PageQuery { range_start_iso:"2026-04-02".into(), range_end_iso:"2026-04-01".into(), ..Default::default() };
        assert_eq!(service.page(q).await.unwrap()["total"], 0);
        assert_eq!(chats(&mongo, &doc!{}, &redis).page(Default::default()).await.unwrap()["total"], 0);
        assert_eq!(service.page(PageQuery { admin_service_only:true, ..query("service","",1) }).await, Err(StatusCode::FORBIDDEN));
        for _ in 0..2 { assert_eq!(service.page(Default::default()).await, Err(STORAGE)); }
        service.presentation.present_page = Some(|_, _| Box::pin(async { Err(error::Error::custom("read")) }));
        assert_eq!(service.page(Default::default()).await, Err(STORAGE));
        assert_eq!(mongo.commands().len(), 4);
    }
}
