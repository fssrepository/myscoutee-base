use crate::{
    common::{first_non_blank, iso, mongo_id, parse_exact_instant},
    domain::notifications::{UserNotification, repository::queries::recipient_notification},
};
use axum::http::StatusCode;
use base64::{Engine, engine::general_purpose::URL_SAFE_NO_PAD};
use futures_util::TryStreamExt;
use mongodb::{
    Collection, Database,
    bson::{Document, doc},
    options::ReturnDocument,
};
use serde::Deserialize;
use serde_json::{Value, json};
use std::collections::{HashMap, HashSet};
use time::OffsetDateTime;

use crate::domain::accounts::repository::notification_profiles as profiles;
#[cfg(feature = "transport")]
use crate::domain::accounts::transport::account_notifications::RemoteNotifications;
#[derive(Clone)]
pub enum InboxAccount {
    Local {
        muted: bool,
    },
    #[cfg(feature = "transport")]
    Remote {
        client: std::sync::Arc<crate::common::transport::Client>,
        demo: bool,
    },
}
impl From<bool> for InboxAccount {
    fn from(muted: bool) -> Self {
        Self::Local { muted }
    }
}

impl InboxAccount {
    #[cfg(feature = "transport")]
    pub(crate) fn for_mode(
        client: Option<&std::sync::Arc<crate::common::transport::Client>>,
        demo: bool,
    ) -> Self {
        match client {
            Some(client) => Self::Remote {
                client: client.clone(),
                demo,
            },
            None => false.into(),
        }
    }
    async fn increment(
        &self,
        db: &Database,
        recipient: &str,
        delta: i32,
    ) -> Result<(), crate::common::bootstrap::Error> {
        match self {
            Self::Local { .. } => profiles::increment_unread_counter(db, recipient, delta).await?,
            #[cfg(feature = "transport")]
            Self::Remote { client, demo } => {
                RemoteNotifications(client.for_mode(*demo))
                    .increment_unread_counter(recipient, delta)
                    .await?
            }
        }
        Ok(())
    }
    pub(super) async fn delivery_profiles(
        &self,
        db: &Database,
        ids: &mut Vec<String>,
        sender: &str,
    ) -> Result<HashMap<String, crate::domain::accounts::Recipient>, crate::common::bootstrap::Error>
    {
        let include = !sender.is_empty() && !ids.is_empty() && !ids.iter().any(|id| id == sender);
        if include {
            ids.push(sender.to_owned());
        }
        let result = self.recipients(db, ids).await;
        if include {
            ids.pop();
        }
        let mut users = result?;
        if !sender.is_empty() {
            let hidden = users
                .get(sender)
                .into_iter()
                .flat_map(|u| &u.blocked_user_ids)
                .collect::<std::collections::HashSet<_>>();
            ids.retain(|id| {
                !hidden.contains(id)
                    && !users
                        .get(id)
                        .is_some_and(|u| u.blocked_user_ids.iter().any(|v| v == sender))
            });
        }
        if include {
            users.remove(sender);
        }
        Ok(users)
    }

    pub(super) async fn recipients(
        &self,
        db: &Database,
        ids: &[String],
    ) -> Result<HashMap<String, crate::domain::accounts::Recipient>, crate::common::bootstrap::Error>
    {
        let rows = match self {
            Self::Local { .. } => profiles::recipients(db, ids).await?,
            #[cfg(feature = "transport")]
            Self::Remote { client, demo } => {
                RemoteNotifications(client.for_mode(*demo))
                    .recipients(ids)
                    .await?
            }
        };
        Ok(rows.into_iter().map(|r| (r.user_id.clone(), r)).collect())
    }
    pub(super) async fn remove_invalid(
        &self,
        db: &Database,
        ids: &[String],
        bad: &HashSet<String>,
    ) -> Result<(i64, usize), crate::common::bootstrap::Error> {
        match self {
            Self::Local { .. } => {
                crate::domain::accounts::Devices(db)
                    .remove_invalid(ids, bad)
                    .await
            }
            #[cfg(feature = "transport")]
            Self::Remote { client, demo } => {
                let result = RemoteNotifications(client.for_mode(*demo))
                    .remove_invalid_push_tokens(ids, bad)
                    .await?;
                Ok((
                    result.removed_tokens.into(),
                    result.changed_users.try_into()?,
                ))
            }
        }
    }
}

pub struct Inbox {
    pub db: Database,
    pub recipient: String,
    pub account: InboxAccount,
    pub community: bool,
}
#[derive(Deserialize, Default)]
#[serde(default, rename_all = "camelCase")]
pub struct KnownItem {
    id: Option<String>,
    revision: Option<i64>,
}
#[derive(Deserialize, Default)]
#[serde(default, rename_all = "camelCase")]
pub struct Boundary {
    id: Option<String>,
    created_at_iso: Option<String>,
}
#[derive(Deserialize, Default)]
#[serde(default, rename_all = "camelCase")]
pub struct Window {
    bucket: Option<String>,
    workspace: Option<String>,
    limit: Option<i32>,
    cursor: Option<String>,
    known_items: Option<Vec<Option<KnownItem>>>,
    loaded_tail: Option<Boundary>,
}
const BAD: StatusCode = StatusCode::BAD_REQUEST;
const STORAGE: StatusCode = StatusCode::SERVICE_UNAVAILABLE;
type Response = Result<Value, StatusCode>;
fn bucket(value: &str) -> Result<&'static str, StatusCode> {
    match value.trim().to_ascii_lowercase().as_str() {
        "" | "new" => Ok("new"),
        "all" => Ok("all"),
        _ => Err(BAD),
    }
}
impl Window {
    pub(crate) fn page_request(bucket: Option<String>, cursor: Option<String>, workspace: Option<String>, limit: Option<i32>) -> Self {
        Self { bucket, cursor, workspace, limit, ..Default::default() }
    }

    pub(crate) fn integration(bucket: Option<String>, cursor: Option<String>, limit: i32) -> Self {
        Self::page_request(bucket, cursor, None, Some(limit))
    }

    fn limit(&self) -> usize {
        self.limit.unwrap_or(20).clamp(1, 50) as usize
    }
    fn workspace(&self) -> &str {
        self.workspace.as_deref().unwrap_or_default()
    }
    fn bucket(&self) -> Result<&'static str, StatusCode> {
        bucket(self.bucket.as_deref().unwrap_or_default())
    }
    fn boundary(&self) -> Result<Option<Boundary>, StatusCode> {
        let Some(token) = self
            .cursor
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
        else {
            return Ok(None);
        };
        let bytes = URL_SAFE_NO_PAD
            .decode(token.trim_end_matches('='))
            .map_err(|_| BAD)?;
        let value = std::str::from_utf8(&bytes).map_err(|_| BAD)?;
        let parts = value.split('\n').collect::<Vec<_>>();
        if parts.len() != 3
            || bucket(parts[0])? != self.bucket()?
            || parse_exact_instant(parts[1]).is_none()
            || parts[2].trim().is_empty()
        {
            return Err(BAD);
        }
        Ok(Some(Boundary {
            id: Some(parts[2].trim().into()),
            created_at_iso: Some(parts[1].into()),
        }))
    }
}
fn revision(row: &UserNotification) -> i64 {
    row.revision.unwrap_or(1).max(1)
}
impl Inbox {
    fn collection(&self) -> Collection<UserNotification> {
        self.db.collection(UserNotification::COLLECTION)
    }
    fn filter(&self, w: &Window) -> Result<Document, StatusCode> {
        let mut f = doc! {"hiddenByBlock":{"$ne":true},"recipientUserId":&self.recipient};
        if w.bucket()? == "new" {
            f.insert("readAtIso", mongodb::bson::Bson::Null);
        }
        match w.workspace() {
            "main" => {
                f.insert("payload.workspaceGroupId", mongodb::bson::Bson::Null);
            }
            v if !v.trim().is_empty() && v != "all" => {
                f.insert("payload.workspaceGroupId", v);
            }
            _ => {}
        }
        Ok(f)
    }
    pub async fn unread(&self) -> Result<u64, StatusCode> {
        self.collection()
            .count_documents(doc! {"hiddenByBlock":{"$ne":true},"recipientUserId":&self.recipient,"readAtIso":null})
            .await
            .map(|n| n.min(i32::MAX as u64))
            .map_err(|_| STORAGE)
    }
    async fn summary(&self, f: Document) -> Response {
        let total = self
            .collection()
            .count_documents(f)
            .await
            .map_err(|_| STORAGE)?;
        let muted = match &self.account {
            InboxAccount::Local { muted } => *muted,
            #[cfg(feature = "transport")]
            InboxAccount::Remote { client, demo } => RemoteNotifications(client.for_mode(*demo))
                .muted(&self.recipient)
                .await
                .map_err(|_| STORAGE)?,
        };
        Ok(json!({"unreadCount":self.unread().await?,"muted":muted,"total":total}))
    }
    async fn fetch(
        &self,
        mut f: Document,
        limit: usize,
        tail: Option<&Boundary>,
        older: bool,
    ) -> Result<Vec<UserNotification>, StatusCode> {
        if let Some(t) = tail
            && let (Some(date), Some(id)) = (&t.created_at_iso, &t.id)
            && !date.trim().is_empty()
            && !id.trim().is_empty()
        {
            let (date_op, id_op) = if older {
                ("$lt", "$lt")
            } else {
                ("$gt", "$gte")
            };
            f.insert(
                "$or",
                vec![
                    doc! {"createdDate":{date_op:date}},
                    doc! {"createdDate":date,"_id":{id_op:mongo_id::value(id)}},
                ],
            );
        }
        self.collection()
            .find(f)
            .sort(doc! {"createdDate":-1,"_id":-1})
            .limit(limit as i64)
            .await
            .map_err(|_| STORAGE)?
            .try_collect()
            .await
            .map_err(|_| STORAGE)
    }
    pub async fn page(&self, w: Window) -> Response {
        let f = self.filter(&w)?;
        let tail = w.boundary()?;
        let mut result = self.summary(f.clone()).await?;
        let mut rows = self.fetch(f, w.limit() + 1, tail.as_ref(), true).await?;
        result["nextCursor"] = Value::Null;
        if rows.len() > w.limit() {
            rows.truncate(w.limit());
            // The page limit is at least one, so truncation always retains an edge.
            let last = &rows[rows.len() - 1];
            result["nextCursor"] = URL_SAFE_NO_PAD
                .encode(format!("{}\n{}\n{}", w.bucket()?, last.created_date, last.id))
                .into();
        }
        result["records"] = self.dto(rows).await?;
        Ok(result)
    }
    pub async fn sync(&self, w: Window) -> Response {
        let f = self.filter(&w)?;
        let unread_only = w.bucket()? == "new";
        let mut revisions = HashMap::new();
        let mut ids = Vec::new();
        let mut size = 0;
        for item in w.known_items.iter().flatten().flatten() {
            let id = item.id.as_deref().unwrap_or_default().trim();
            if id.is_empty() {
                continue;
            }
            size += 1;
            if size > 500 {
                return Err(BAD);
            }
            if revisions
                .insert(id, item.revision.unwrap_or(1).max(1))
                .is_none()
            {
                ids.push(id)
            }
        }
        let mut cached = HashMap::new();
        if !ids.is_empty() {
            let mut cursor=self.collection().find(doc!{"hiddenByBlock":{"$ne":true},"recipientUserId":&self.recipient,"_id":{"$in":ids.iter().map(|id|mongo_id::value(id)).collect::<Vec<_>>()}}).await.map_err(|_|STORAGE)?;
            while let Some(row) = cursor.try_next().await.map_err(|_| STORAGE)? {
                cached.insert(row.id.clone(), row);
            }
        }
        let mut removed = Vec::new();
        let mut positions = HashMap::new();
        let mut upserts = Vec::new();
        let mut add = |r: UserNotification| {
            if revisions.get(r.id.as_str()) == Some(&revision(&r)) {
                return;
            }
            if let Some(pos) = positions.get(&r.id) {
                upserts[*pos] = r
            } else {
                positions.insert(r.id.clone(), upserts.len());
                upserts.push(r)
            }
        };
        for id in ids {
            let Some(row) = cached.remove(id) else {
                removed.push(id);
                continue;
            };
            let group = row
                .payload
                .get("workspaceGroupId")
                .map(String::as_str)
                .unwrap_or_default();
            let matches = match w.workspace() {
                "main" => group.trim().is_empty(),
                "all" => true,
                v => v.trim().is_empty() || v == group,
            };
            if !matches || unread_only && !row.read_at_iso.trim().is_empty() {
                removed.push(id)
            } else {
                add(row)
            }
        }
        let loaded = self
            .fetch(
                f.clone(),
                (size + w.limit()).min(500),
                w.loaded_tail.as_ref(),
                false,
            )
            .await?;
        for r in loaded {
            add(r)
        }
        let mut result = self.summary(f).await?;
        result["removedIds"] = json!(removed);
        result["upserts"] = self.dto(upserts).await?;
        Ok(result)
    }
    fn read_update(&self, now: &str) -> Vec<Document> {
        vec![
            doc! {"$set":{"updatedUser":{"$literal":&self.recipient},"readAtIso":now,"updatedDate":now,"revision":{"$add":[{"$ifNull":["$revision",1i64]},1i64]}}},
        ]
    }
    // None acknowledges the channel. Some([]) acknowledges no messages.
    pub async fn mark_chat_read(
        &self,
        chat: &str,
        ids: Option<&[String]>,
    ) -> Result<(), StatusCode> {
        if self.recipient.is_empty() || chat.is_empty() || ids.is_some_and(<[String]>::is_empty) {
            return Ok(());
        }
        let mut filter = doc! {"hiddenByBlock":{"$ne":true},"recipientUserId":&self.recipient,"kind":"chat-message","sourceType":"chat","sourceId":chat,"readAtIso":null};
        if let Some(selected) = ids {
            filter.insert("payload.messageId", doc! {"$in":selected});
        }
        self.mark_unread_by_source(filter).await
    }
    pub async fn mark_event_invitation_resolved(&self, id: &str) -> Result<(), StatusCode> {
        if self.recipient.is_empty() || id.is_empty() {
            return Ok(());
        }
        self.mark_unread_by_source(doc!{"hiddenByBlock":{"$ne":true},"recipientUserId":&self.recipient,"kind":"event-invite","sourceType":"event","sourceId":id,"readAtIso":null}).await
    }
    async fn mark_unread_by_source(&self, filter: Document) -> Result<(), StatusCode> {
        let updated = self
            .collection()
            .update_many(filter, self.read_update(&iso(OffsetDateTime::now_utc())))
            .await
            .map_err(|_| STORAGE)?;
        if updated.modified_count > 0 {
            self.increment(-i32::try_from(updated.modified_count).map_err(|_| STORAGE)?)
                .await?;
        }
        Ok(())
    }
    async fn increment(&self, delta: i32) -> Result<(), StatusCode> {
        self.account
            .increment(&self.db, &self.recipient, delta)
            .await
            .map_err(|_| STORAGE)
    }
    pub async fn read(&self, id: &str) -> Response {
        let id = id.trim();
        if id.is_empty() {
            return Err(BAD);
        }
        let now = iso(OffsetDateTime::now_utc());
        // Only the request changing unread to read decrements the account counter.
        let changed = self
            .collection()
            .find_one_and_update(
                doc! {"_id":mongo_id::value(id),"hiddenByBlock":{"$ne":true},"recipientUserId":&self.recipient,"readAtIso":null},
                self.read_update(&now),
            )
            .return_document(ReturnDocument::After)
            .await
            .map_err(|_| STORAGE)?;
        let update = changed.is_some();
        let row = if let Some(row) = changed {
            self.increment(-1).await?;
            row
        } else {
            recipient_notification(&self.db, id, &self.recipient)
                .await
                .map_err(|_| STORAGE)?
                .ok_or(StatusCode::NOT_FOUND)?
        };
        let members = update
            && row.source_type == "community"
            && row
                .payload
                .get("communityAttention")
                .is_some_and(|s| s == "members");
        let unread = self.unread().await?;
        let mut result = json!({"notification":self.dto(vec![row]).await?[0],"unreadCount":unread});
        if self.community {
            result["communityActivityDelta"] = if members { (-1).into() } else { 0.into() }
        }
        Ok(result)
    }
    pub async fn set_muted(&self, muted: bool) -> Response {
        match &self.account {
            InboxAccount::Local { .. } => profiles::set_muted(&self.db, &self.recipient, muted)
                .await
                .map_err(|_| STORAGE)?,
            #[cfg(feature = "transport")]
            InboxAccount::Remote { client, demo } => RemoteNotifications(client.for_mode(*demo))
                .set_muted(&self.recipient, muted)
                .await
                .map_err(|_| STORAGE)?,
        }
        Ok(json!({"muted":muted}))
    }
    async fn dto(&self, rows: Vec<UserNotification>) -> Response {
        let ids: HashSet<_> = rows
            .iter()
            .map(|r| r.sender_user_id.as_str())
            .filter(|id| !id.is_empty())
            .collect();
        let ids = ids.into_iter().map(str::to_owned).collect::<Vec<_>>();
        let senders = match &self.account {
            InboxAccount::Local { .. } => profiles::senders(&self.db, &ids)
                .await
                .map_err(|_| STORAGE)?,
            #[cfg(feature = "transport")]
            InboxAccount::Remote { client, demo } => RemoteNotifications(client.for_mode(*demo))
                .senders(&ids)
                .await
                .map_err(|_| STORAGE)?,
        };
        let senders: HashMap<_, _> = senders
            .into_iter()
            .map(|s| (s.user_id, (s.name, s.avatar_url)))
            .collect();
        Ok(Value::Array(rows.into_iter().map(|r|{
 let user=senders.get(&r.sender_user_id);
 let name=user.map(|s|s.0.as_str()).unwrap_or_default();
 let avatar=user.map(|s|s.1.as_str()).unwrap_or_default();
 let payload=|k:&str|r.payload.get(k).map(String::as_str).unwrap_or_default();
 json!({"id":r.id,"recipientUserId":r.recipient_user_id.trim(),"kind":r.kind.trim(),"category":r.category.trim(),"title":r.title.trim(),"message":r.message.trim(),
 "createdAtIso":r.created_date.trim(),"readAtIso":first_non_blank([r.read_at_iso.as_str()]),"senderUserId":first_non_blank([r.sender_user_id.as_str()]),
 "senderName":first_non_blank([name,payload("senderName")]),"senderAvatarUrl":first_non_blank([avatar,payload("senderAvatarUrl")]),
 "actionPath":r.action_path.trim(),"sourceType":r.source_type.trim(),"sourceId":r.source_id.trim(),"payload":r.payload,"occurrenceCount":r.occurrence_count.unwrap_or(1).max(1),"revision":revision(&r)})
 }).collect()))
    }
}

use crate::domain::notifications::NotificationOutboxItem;
fn category(i: &NotificationOutboxItem) -> &'static str {
    match i.notification_type.as_str() {
        "case-reminder" | "announcement-closed" => return "scheduled",
        "event-member-approved" => return "event-admin",
        _ => (),
    }
    let haystack = format!(
        "{} {} {}",
        i.notification_type, i.recipient_scope, i.entity_type
    )
    .to_ascii_lowercase();
    let has = |words: &[&str]| words.iter().any(|w| haystack.contains(w));
    if has(&["scheduled", "scheduler", "random-group", "random-room"]) {
        "scheduled"
    } else if has(&["app-admin", "admin-param", "moderation"]) {
        "app-admin"
    } else if has(&["asset"]) {
        "asset"
    } else if has(&["chat"]) {
        "chat"
    } else if has(&["event"]) {
        if has(&[
            "manager",
            "admin",
            "stage",
            "tournament",
            "ticketing",
            "checkout",
        ]) {
            "event-admin"
        } else {
            "event"
        }
    } else {
        "user"
    }
}
fn internal_path(raw: &str) -> String {
    let raw = raw.trim();
    let path = raw.split(['?', '#']).next().unwrap_or_default();
    if path.is_empty() || !crate::common::valid_percent_escapes(path) {
        return "/game".into();
    }
    // URL joining would turn a bare authority into "/" and treat "///chat" as a host.
    let normalized;
    let link = if raw.starts_with("///") {
        normalized = format!("/{}", raw.trim_start_matches('/'));
        &normalized
    } else {
        let authority = path.strip_prefix("//").or_else(|| {
            path.split_once("://")
                .filter(|(scheme, _)| !scheme.contains('/'))
                .map(|(_, rest)| rest)
        });
        if authority.is_some_and(|rest| !rest.contains('/')) {
            return "/game".into();
        }
        raw
    };
    let Ok(u) = url::Url::parse("https://localhost/").and_then(|b| b.join(link)) else {
        return "/game".into();
    };
    if u.cannot_be_a_base() {
        return "/game".into();
    }
    format!(
        "/{}",
        u[url::Position::BeforePath..].trim_start_matches('/')
    )
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct PreviousDelivery {
    read_at_iso: Option<String>,
    hidden_by_block: Option<bool>,
}

impl super::notification_outbox::Outbox<'_> {
    pub(super) async fn materialize(
        &self,
        i: &NotificationOutboxItem,
        now: &str,
        account: &InboxAccount,
        mut session: Option<&mut mongodb::ClientSession>,
    ) -> Result<(), crate::common::bootstrap::Error> {
        use mongodb::{
            bson,
            error::{ErrorKind, WriteFailure},
        };
        let field = |k: &str| i.payload.get(k).map(|s| s.trim()).unwrap_or_default();
        let rows = self.db.collection::<PreviousDelivery>(UserNotification::COLLECTION);
        for recipient in &i.recipient_user_ids {
            let key = format!(
                "{}:{recipient}",
                first_non_blank([i.sync_key.as_str(), &i.id]).unwrap_or_default()
            );
            let mut message = doc! {"outboxId":&i.id,"kind":&i.notification_type,"category":category(i),"title":first_non_blank([i.title.as_str(),field("title"),"Notification"]),
            "message":first_non_blank([i.body.as_str(),field("body"),"You have a new update."]),"senderUserId":first_non_blank([field("senderUserId"),field("actorUserId"),i.created_user.as_str()]),
            "actionPath":internal_path(first_non_blank([i.click_url.as_str(),field("url")]).unwrap_or_default()),"sourceType":&i.entity_type,"sourceId":&i.entity_id,"payload":bson::to_document(&i.payload)?,
            "createdDate":&i.created_date,"createdUser":&i.created_user,"updatedDate":now,"updatedUser":&i.created_user};
            let group = field("notification_aggregation_key");
            let increment = if !group.is_empty() {
                let write = rows.find_one_and_update(doc!{"aggregationKey":format!("{recipient}:{group}")}, doc! {
                        "$setOnInsert":{"syncKey":key,"recipientUserId":recipient},
                        "$set":message,
                        "$inc":{"occurrenceCount":1,"revision":1i64},
                        "$unset":{"readAtIso":"","hiddenByBlock":""},
                    })
                    .projection(doc!{"_id":0, "readAtIso":1, "hiddenByBlock":1})
                    .upsert(true);
                let previous = match session.as_deref_mut() {
                    Some(tx) => write.session(tx).await?,
                    None => write.await?,
                };
                previous.is_none_or(|row| row.hidden_by_block == Some(true)
                    || row.read_at_iso.is_some_and(|date| !date.is_empty()))
            } else {
                message.insert("recipientUserId", recipient);
                message.insert("occurrenceCount", 1);
                message.insert("revision", 1i64);
                let write = rows
                    .update_one(doc! {"syncKey":key}, doc! {"$setOnInsert":message})
                    .upsert(true);
                if let Some(tx) = session.as_deref_mut() {
                    write.session(tx).await?.upserted_id.is_some()
                } else {
                    match write.await {
                        Ok(r) => r.upserted_id.is_some(),
                        Err(e) if matches!(e.kind.as_ref(), ErrorKind::Write(WriteFailure::WriteError(w)) if w.code == 11000) => false,
                        Err(e) => return Err(e.into()),
                    }
                }
            };
            if increment {
                if let Some(tx) = session.as_deref_mut() {
                    profiles::increment_in_session(self.db, recipient, 1, Some(tx)).await?;
                } else {
                    account.increment(self.db, recipient, 1).await?;
                }
            }
        }
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use super::super::notification_outbox::Outbox;
    use crate::mongo_test::{Mongo, cursor};

    fn outbox(mongo: &Mongo) -> Outbox<'_> {
        Outbox { db: &mongo.db, routing: Default::default(), firebase: false, demo: false, group: None }
    }

    fn item(aggregate: bool) -> NotificationOutboxItem {
        let mut item = NotificationOutboxItem {
            id: "stored".into(), recipient_user_ids: vec!["owner".into()],
            notification_type: "chat".into(), created_user: "actor".into(),
            ..Default::default()
        };
        if aggregate {
            item.payload.insert("notification_aggregation_key".into(), " chat ".into());
        }
        item
    }

    fn modified(n: i64) -> Document {
        doc!{"ok":1,"n":n,"nModified":n}
    }

    fn inserted() -> Document {
        doc!{"ok":1,"n":1,"nModified":0,"upserted":[{"index":0,"_id":"n"}]}
    }

    fn update(command: &Document) -> &Document {
        command.get_array("updates").unwrap()[0].as_document().unwrap()
    }

    #[tokio::test]
    async fn delivery_checks_both_block_directions_and_preserves_requested_sender() {
        let users = cursor("users", vec![
            doc!{"userId":"a","blockedUserIds":["b"]}, doc!{"userId":"b"},
            doc!{"userId":"c","blockedUserIds":["a"]},
        ]);
        let mongo = Mongo::new(vec![users.clone(), users, cursor("users", vec![doc!{"userId":"a"}]),
            doc!{"ok":0,"code":13,"errmsg":"denied"}]).await;
        let account: InboxAccount = false.into();
        let mut ids = vec!["b".into(), "c".into(), "other".into()];
        let profiles = account.delivery_profiles(&mongo.db, &mut ids, "a").await.unwrap();
        assert_eq!(ids, ["other"]);
        assert!(!profiles.contains_key("a"));
        let mut ids = vec!["a".into(), "b".into(), "c".into()];
        let profiles = account.delivery_profiles(&mongo.db, &mut ids, "a").await.unwrap();
        assert!(profiles.contains_key("a"));
        assert_eq!(ids, ["a"]);
        account.delivery_profiles(&mongo.db, &mut ids, "").await.unwrap();
        assert_eq!(ids, ["a"]);
        assert!(account.delivery_profiles(&mongo.db, &mut ids, "other").await.is_err());
        assert_eq!(ids, ["a"]);
        ids.clear();
        assert!(account.delivery_profiles(&mongo.db, &mut ids, "a").await.unwrap().is_empty());
        let commands = mongo.commands();
        assert_eq!(commands.len(), 4);
        assert_eq!(commands[0].get_document("filter").unwrap(), &doc!{"userId":{"$in":["b","c","other","a"]}});
    }

    #[tokio::test]
    async fn invalid_address_cleanup_delegates_to_the_registered_device_store() {
        let mongo = Mongo::new(vec![cursor("users", vec![doc!{"userId":"owner",
            "devices":[{"huaweiToken":"invalid"},{"firebaseToken":"keep"}]}]), modified(1)]).await;
        let account: InboxAccount = false.into();
        let removed = account.remove_invalid(&mongo.db, &["owner".into()], &["hms:invalid".into()].into()).await.unwrap();
        assert_eq!(removed, (1, 1));
        assert_eq!(update(&mongo.commands()[1]).get_document("u").unwrap(),
            &doc!{"$set":{"devices":[{"firebaseToken":"keep"}]}});
    }

    #[tokio::test]
    async fn incomplete_tails_do_not_truncate_cross_workspace_sync() {
        for (workspace, tail) in [("all", json!({})), ("", json!({"createdAtIso":" ","id":"a"})),
            ("all", json!({"createdAtIso":"now","id":" "}))] {
            let count = cursor("userNotifications", vec![doc!{"n":1}]);
            let mongo = Mongo::new(vec![
                cursor("userNotifications", vec![doc!{"_id":"a","payload":{"workspaceGroupId":"g"}}]),
                cursor("userNotifications", vec![]), count.clone(), count,
            ]).await;
            let inbox = Inbox { db: mongo.db.clone(), recipient: "owner".into(), account: false.into(), community: false };
            let integration = Window::integration(Some("all".into()), None, 100);
            assert_eq!(integration.limit(), 50);
            assert_eq!(inbox.filter(&integration).unwrap(), doc!{"hiddenByBlock":{"$ne":true},"recipientUserId":"owner"});
            let window = serde_json::from_value(json!({"workspace":workspace,"loadedTail":tail,"knownItems":[{"id":"a"}]})).unwrap();
            let result = inbox.sync(window).await.unwrap();
            assert_eq!(result["removedIds"], json!([]));
            assert_eq!(result["upserts"], json!([]));
            assert_eq!(mongo.commands()[1].get_document("filter").unwrap(),
                &doc!{"hiddenByBlock":{"$ne":true},"recipientUserId":"owner","readAtIso":null});
        }
    }

    #[test]
    fn notification_links_keep_only_internal_paths_and_valid_escapes() {
        for (link, expected) in [
            ("", "/game"), ("?a=b", "/game"), ("https://example.test", "/game"),
            ("//example.test", "/game"), ("https://example.test/", "/"),
            ("https://example.test/events/1?a=2#seat", "/events/1?a=2#seat"),
            ("///chat", "/chat"), ("https://example.test//chat", "/chat"),
            ("/cards/one%20two", "/cards/one%20two"), ("/invalid%", "/game"),
            ("/bad%xx", "/game"), ("https://[bad/path", "/game"), ("mailto:abc", "/game"),
            ("cards/1", "/cards/1"), ("file://host", "/game"),
            ("/cards/https://a", "/cards/https://a"),
        ] {
            assert_eq!(internal_path(link), expected, "{link}");
        }
    }

    #[test]
    fn notification_category_precedence_matches_the_inbox() {
        let mut alert = item(false);
        for (kind, expected) in [
            ("case-reminder", "scheduled"), ("announcement-closed", "scheduled"),
            ("event-member-approved", "event-admin"), ("chat-message", "chat"),
            ("event-invite", "event"), ("asset-review", "asset"), ("event-stage", "event-admin"),
            ("event-scheduler", "scheduled"), ("moderation", "app-admin"), ("profile", "user"),
            ("chat-asset", "asset"), ("moderation-asset", "app-admin"),
        ] {
            alert.notification_type = kind.into();
            assert_eq!(category(&alert), expected);
        }
    }

    #[tokio::test]
    async fn aggregate_reopens_hidden_and_read_rows_but_does_not_double_count() {
        for (prior, increment) in [
            (doc!{"ok":1, "value":null}, true),
            (doc!{"ok":1, "value":{"readAtIso":"yesterday"}}, true),
            (doc!{"ok":1, "value":{"hiddenByBlock":true}}, true),
            (doc!{"ok":1, "value":{"readAtIso":""}}, false),
            (doc!{"ok":1, "value":{}}, false),
        ] {
            let mut replies = vec![prior];
            if increment { replies.push(modified(1)); }
            let mongo = Mongo::new(replies).await;
            outbox(&mongo).materialize(&item(true), "now", &false.into(), None).await.unwrap();
            let commands = mongo.commands();
            assert_eq!(commands.len(), if increment { 2 } else { 1 });
            let command = &commands[0];
            assert_eq!(command.get_document("query").unwrap(), &doc!{"aggregationKey":"owner:chat"});
            assert!(command.get_bool("upsert").unwrap());
            let update_doc = command.get_document("update").unwrap();
            assert_eq!(update_doc.get_document("$unset").unwrap(), &doc!{"readAtIso":"","hiddenByBlock":""});
            assert_eq!(update_doc.get_document("$inc").unwrap(), &doc!{"occurrenceCount":1,"revision":1_i64});
            assert_eq!(update_doc.get_document("$setOnInsert").unwrap(),
                &doc!{"syncKey":"stored:owner","recipientUserId":"owner"});
            if increment {
                let change = update(&commands[1]);
                assert_eq!(change.get_document("q").unwrap(), &doc!{"userId":"owner"});
                assert_eq!(change.get_document("u").unwrap(), &doc!{"$inc":{"activities.notifications":1}});
            }
        }
    }

    #[tokio::test]
    async fn inbox_and_counter_writes_share_the_callers_transaction() {
        for (aggregate, result, changed) in [
            (true, doc!{"ok":1,"value":{"hiddenByBlock":true}}, true),
            (false, inserted(), true), (false, modified(0), false),
        ] {
            let mut replies = vec![result];
            if changed { replies.push(modified(1)); }
            replies.push(doc!{"ok":1});
            let mongo = Mongo::new(replies).await;
            let mut tx = mongo.db.client().start_session().await.unwrap();
            tx.start_transaction().await.unwrap();
            outbox(&mongo).materialize(&item(aggregate), "now", &false.into(), Some(&mut tx)).await.unwrap();
            tx.commit_transaction().await.unwrap();
            let commands = mongo.commands();
            assert_eq!(commands.len(), if changed { 3 } else { 2 });
            assert!(commands[0].get_bool("startTransaction").unwrap());
            assert!(commands.last().unwrap().contains_key("commitTransaction"));
            for command in &commands {
                assert_eq!(command.get("txnNumber"), commands[0].get("txnNumber"));
                assert_eq!(command.get("lsid"), commands[0].get("lsid"));
                assert!(!command.get_bool("autocommit").unwrap());
            }
        }
    }

    #[tokio::test]
    async fn ordinary_delivery_increments_only_for_a_new_row_and_propagates_storage_errors() {
        let failed = doc!{"ok":0,"code":13,"errmsg":"denied"};
        let duplicate = doc!{"ok":1,"n":0,"nModified":0,"writeErrors":[{"index":0,"code":11000,"errmsg":"duplicate"}]};
        for (aggregate, replies, error) in [
            (false, vec![inserted(), modified(1)], false), (false, vec![modified(0)], false),
            (false, vec![duplicate], false),
            (false, vec![doc!{"ok":1,"n":0,"nModified":0,"writeErrors":[{"index":0,"code":121,"errmsg":"invalid"}]}], true), (false, vec![failed.clone()], true),
            (false, vec![inserted(), failed.clone()], true), (true, vec![failed], true),
        ] {
            let size = replies.len();
            let mongo = Mongo::new(replies).await;
            let result = outbox(&mongo).materialize(&item(aggregate), "now", &false.into(), None).await;
            assert_eq!(result.is_err(), error);
            let commands = mongo.commands();
            assert_eq!(commands.len(), size);
            if !aggregate {
                let change = update(&commands[0]);
                assert_eq!(change.get_document("q").unwrap(), &doc!{"syncKey":"stored:owner"});
                let row = change.get_document("u").unwrap().get_document("$setOnInsert").unwrap();
                assert_eq!(row.get_str("recipientUserId").unwrap(), "owner");
                assert_eq!(row.get_str("senderUserId").unwrap(), "actor");
                assert_eq!(row.get_str("category").unwrap(), "chat");
                assert_eq!(row.get_str("actionPath").unwrap(), "/game");
            }
        }
    }

    #[tokio::test]
    async fn failed_source_updates_never_decrement_an_unconfirmed_count() {
        let failed = doc!{"ok":0,"code":13,"errmsg":"denied"};
        for replies in [vec![failed.clone()], vec![modified(i32::MAX as i64 + 1)], vec![modified(1), failed]] {
            let count = replies.len();
            let mongo = Mongo::new(replies).await;
            let inbox = Inbox { db: mongo.db.clone(), recipient: "owner".into(), account: false.into(), community: false };
            assert_eq!(inbox.mark_chat_read("room", None).await, Err(STORAGE));
            assert_eq!(mongo.commands().len(), count);
        }
    }

    #[tokio::test]
    async fn only_matching_unread_sources_decrement_the_counter() {
        let mongo = Mongo::new(vec![modified(2), modified(1), modified(0), modified(1), modified(1)]).await;
        let mut inbox = Inbox { db: mongo.db.clone(), recipient: String::new(), account: false.into(), community: false };
        inbox.mark_chat_read("room", None).await.unwrap();
        inbox.mark_event_invitation_resolved("event").await.unwrap();
        inbox.recipient = "owner".into();
        inbox.mark_chat_read("", None).await.unwrap();
        inbox.mark_chat_read("room", Some(&[])).await.unwrap();
        inbox.mark_event_invitation_resolved("").await.unwrap();
        inbox.mark_chat_read("room", Some(&["m1".into(), "m2".into()])).await.unwrap();
        inbox.mark_chat_read("room", None).await.unwrap();
        inbox.mark_event_invitation_resolved("event").await.unwrap();
        let commands = mongo.commands();
        assert_eq!(commands.len(), 5);
        for (n, kind) in [(0, "chat-message"), (2, "chat-message"), (3, "event-invite")] {
            let query = update(&commands[n]).get_document("q").unwrap();
            assert_eq!(query.get_str("kind").unwrap(), kind);
            assert_eq!(query.get_str("recipientUserId").unwrap(), "owner");
            assert!(query.is_null("readAtIso"));
            assert_eq!(query.get_document("hiddenByBlock").unwrap(), &doc!{"$ne":true});
            assert_eq!(query.contains_key("payload.messageId"), n == 0);
        }
        for (index, delta) in [(1, -2), (4, -1)] {
            assert_eq!(update(&commands[index]).get_document("u").unwrap(), &doc!{"$inc":{"activities.notifications":delta}});
        }
    }
}
