use super::chat::{Chats, Snapshot};
use crate::{
    common::iso,
    domain::{
        chat::{
            Chat, ChatMessage, ChatReadAvatarRecord,
            mapper::{
                chat::{nullable, text, unread},
                chat_message::{self as mapper, message_initials},
            },
            repository::queries,
        },
        notifications::service::user_notification::{Inbox, InboxAccount},
    },
};
use axum::http::StatusCode;
use mongodb::bson::{self, Bson, Document, doc};
use serde_json::{Value, json};
use time::OffsetDateTime;

const STORAGE: StatusCode = StatusCode::SERVICE_UNAVAILABLE;

fn unread_message(id: &str, viewer: &str) -> Document {
    doc! {"chatId":id,"senderAvatar.id":{"$ne":viewer},"messageReadByUserIds":{"$ne":viewer},"deletedAtIso":{"$in":[null,""]}}
}

impl Chats<'_> {
    pub(super) fn notification_account(&self) -> InboxAccount {
        #[cfg(feature = "transport")]
        {
            InboxAccount::for_mode(self.inbox_client.as_ref(), self.demo)
        }
        #[cfg(not(feature = "transport"))]
        {
            false.into()
        }
    }

    fn inbox(&self, recipient: &str) -> Inbox {
        let account = self.notification_account();
        Inbox {
            db: self.db.clone(),
            recipient: recipient.to_owned(),
            community: false,
            account,
        }
    }

    pub async fn messages(
        &self,
        id: &str,
        cursor: &str,
        target: &str,
        limit: i32,
        mark_viewed: bool,
    ) -> Result<Value, StatusCode> {
        let snapshot = self.require(id).await?;
        let viewer = text(&snapshot.actor, "userId");
        let id = &snapshot.chat().chat_id;
        let limit = limit.clamp(1, 100) as u64;
        let cursor = cursor.trim();
        let target = target.trim();
        let mut start = cursor.parse::<i32>().unwrap_or_default().max(0) as u64;
        if !target.is_empty() {
            let m = queries::message(self.db, id, target)
                .await
                .map_err(|_| STORAGE)?
                .ok_or(StatusCode::NOT_FOUND)?;
            if cursor.is_empty() {
                start = queries::messages_after(self.db, id, &m.sent_at_iso)
                    .await
                    .map_err(|_| STORAGE)?
                    / limit
                    * limit;
            }
        }
        let total = queries::message_count(self.db, id)
            .await
            .map_err(|_| STORAGE)?;
        let mut read = Value::Null;
        let mut items = Vec::new();
        if start < total {
            let mut messages =
                queries::message_page(self.db, id, start / limit * limit, limit as i64)
                    .await
                    .map_err(|_| STORAGE)?;
            if mark_viewed {
                read = self
                    .mark_read(
                        &snapshot,
                        &mut messages,
                        target,
                        start == 0 && target.is_empty(),
                    )
                    .await?;
            }
            let ids = mapper::profile_ids(&messages);
            let profiles = self
                .profiles(ids.iter().map(String::as_str).collect())
                .await?;
            items = messages
                .iter()
                .map(|m| mapper::message(m, viewer, &profiles, self.presentation.system_text))
                .collect();
        }
        let next = start + items.len() as u64;
        let unread = self.inbox(viewer).unread().await?;
        Ok(
            json!({"items":items,"total":total,"nextCursor":(next<total).then(||next.to_string()),"read":read,"notificationUnread":unread}),
        )
    }

    pub async fn adjust_counters(&self, chat: &Chat, delta: i32) -> Result<(), StatusCode> {
        if delta == 0 || chat.owner_user_id.is_empty() {
            return Ok(());
        }
        let context = match chat.channel_type.as_str() {
            "contact" => Some("contacts"),
            "appSupport" | "supportCase" => Some("appSupport"),
            other => self
                .presentation
                .channels
                .iter()
                .find_map(|(name, channel)| (*channel == other).then_some(*name)),
        };
        let mut changes = doc! {"activities.chats":delta,"activities.chat.all":delta};
        if let Some(name) = context {
            changes.insert(format!("activities.chat.{name}"), delta);
        }
        self.db
            .collection::<Document>("users")
            .update_one(doc! {"userId":&chat.owner_user_id}, doc! {"$inc":changes})
            .await
            .map_err(|_| STORAGE)?;
        Ok(())
    }

    // Compute the delta from the previous stored count, including concurrent readers.
    async fn reduce_unread(
        &self,
        chat: &Chat,
        viewer: &str,
        count: i32,
        whole: bool,
    ) -> Result<i32, StatusCode> {
        if chat.owner_user_id != viewer {
            return Ok(0);
        }
        if !whole && count == 0 {
            return Ok(unread(chat));
        }
        let remaining = if whole {
            Bson::Int32(0)
        } else {
            Bson::Document(doc! {"$max":[0,{"$subtract":["$unread",count]}]})
        };
        let old=self.db.collection::<Chat>(Chat::COLLECTION).find_one_and_update(
 doc!{"id":&chat.chat_id,"ownerUserId":viewer,"unread":{"$gt":0}},
 vec![doc!{"$set":{"unread":remaining,"revision":{"$add":[{"$max":[1i64,"$revision"]},1i64]}}}]
 ).await.map_err(|_|STORAGE)?;
        let Some(previous) = old else { return Ok(0) };
        let before = unread(&previous);
        let after = if whole { 0 } else { (before - count).max(0) };
        self.adjust_counters(&previous, after - before).await?;
        Ok(after)
    }

    pub(super) async fn mark_read(
        &self,
        snapshot: &Snapshot,
        messages: &mut [ChatMessage],
        target: &str,
        whole: bool,
    ) -> Result<Value, StatusCode> {
        let u = &snapshot.actor;
        let viewer = text(u, "userId");
        let id = &snapshot.chat().chat_id;
        let now = iso(OffsetDateTime::now_utc());
        let inbox = self.inbox(nullable(text(u, "accountUserId")).unwrap_or(viewer));
        if whole {
            inbox.mark_chat_read(id, None).await?
        }
        let initials = nullable(text(u, "initials"))
            .map(str::to_owned)
            .unwrap_or_else(|| message_initials(nullable(text(u, "name")).unwrap_or(viewer)));
        let reader = ChatReadAvatarRecord {
            id: viewer.to_owned(),
            initials,
            gender: mapper::gender(text(u, "gender")).into(),
        };
        let collection = self.db.collection::<ChatMessage>(ChatMessage::COLLECTION);
        let update = doc! {"$addToSet":{"readBy":bson::to_document(&reader).map_err(|_|STORAGE)?,"messageReadByUserIds":viewer}};
        let mut ids = Vec::new();
        for m in messages {
            let key = m.id.trim();
            if key.is_empty()
                || (!target.is_empty() && key != target)
                || !m.deleted_at_iso.trim().is_empty()
                || m.sender_avatar
                    .as_ref()
                    .is_some_and(|s| s.id.trim() == viewer)
                || m.read_by.iter().any(|r| r.id.trim() == viewer)
            {
                continue;
            }
            if !whole {
                let mut filter = unread_message(id, viewer);
                filter.insert("id", key);
                let result = collection
                    .update_one(filter, update.clone())
                    .await
                    .map_err(|_| STORAGE)?;
                if result.modified_count == 0 {
                    continue;
                }
                m.read_by.push(reader.clone());
                m.message_read_by_user_ids.push(viewer.to_owned());
            }
            ids.push(key.to_owned());
        }
        if whole {
            let previous = snapshot.chat().owner_user_id == viewer && unread(snapshot.chat()) > 0;
            if !previous && ids.is_empty() {
                return Ok(Value::Null);
            }
            let result = collection
                .update_many(unread_message(id, viewer), update)
                .await
                .map_err(|_| STORAGE)?;
            if !previous && result.modified_count == 0 {
                return Ok(Value::Null);
            }
        } else if ids.is_empty() {
            return Ok(Value::Null);
        }
        let unread = self
            .reduce_unread(snapshot.chat(), viewer, ids.len() as i32, whole)
            .await?;
        if !whole {
            inbox.mark_chat_read(id, Some(&ids)).await?
        }
        let avatar = mapper::avatar(viewer, &reader.initials, &reader.gender, Some(u));
        if !ids.is_empty() {
            self.publish(json!({"type":"read","chatId":id,"senderId":viewer,"senderInitials":avatar["initials"],"senderGender":avatar["gender"],"senderImageUrl":avatar["imageUrl"],"messageIds":ids,"readAtIso":now,"unread":unread})).await;
        }
        Ok(
            json!({"userId":viewer,"userInitials":avatar["initials"],"userGender":avatar["gender"],"userImageUrl":avatar["imageUrl"],"messageIds":ids,"readAtIso":now,"unread":unread}),
        )
    }
}
