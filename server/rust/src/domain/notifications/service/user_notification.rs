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
        let mut users = self.recipients(db, ids).await?;
        if include {
            ids.pop();
        }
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
    if raw.trim().is_empty() {
        return "/game".into();
    }
    let Ok(u) = url::Url::parse("https://localhost/").and_then(|b| b.join(raw)) else {
        return "/game".into();
    };
    if u.cannot_be_a_base() || u.path().is_empty() {
        return "/game".into();
    }
    format!(
        "/{}",
        u[url::Position::BeforePath..].trim_start_matches('/')
    )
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
        let rows = self
            .db
            .collection::<UserNotification>(UserNotification::COLLECTION);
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
                let previous=rows.find_one_and_update(doc!{"aggregationKey":format!("{recipient}:{group}")},
 doc!{"$setOnInsert":{"syncKey":key,"recipientUserId":recipient},"$set":message,"$inc":{"occurrenceCount":1,"revision":1i64},"$unset":{"readAtIso":""}}).upsert(true).await?;
                previous.is_none_or(|n| !n.read_at_iso.is_empty())
            } else {
                message.insert("recipientUserId", recipient);
                message.insert("occurrenceCount", 1);
                message.insert("revision", 1i64);
                let write = rows
                    .update_one(doc! {"syncKey":key}, doc! {"$setOnInsert":message})
                    .upsert(true);
                if let Some(tx) = session.as_deref_mut() {
                    if write.session(&mut *tx).await?.upserted_id.is_some() {
                        profiles::increment_in_session(self.db, recipient, 1, Some(tx)).await?;
                    }
                    continue;
                }
                match write.await {
                    Ok(r) => r.upserted_id.is_some(),
                    Err(e) if matches!(e.kind.as_ref(),ErrorKind::Write(WriteFailure::WriteError(w)) if w.code==11000) => {
                        false
                    }
                    Err(e) => return Err(e.into()),
                }
            };
            if increment {
                account.increment(self.db, recipient, 1).await?;
            }
        }
        Ok(())
    }
}
