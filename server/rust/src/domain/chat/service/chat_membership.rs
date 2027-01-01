use super::{
    chat::{Chats, request_room_id},
    chat_access_changes::storage,
    contact_permission::pair_id,
};
use crate::{
    common::iso,
    domain::{
        accounts::{count, profile_strings},
        chat::{
            Chat, ContactChatAccess,
            mapper::chat::{nullable, text},
        },
    },
};
use axum::http::StatusCode;
use mongodb::{
    ClientSession,
    bson::{Bson, Document, doc},
    options::ReturnDocument,
};
use serde_json::{Value, json};
use std::collections::HashMap;
use time::OffsetDateTime;

const MISSING: StatusCode = StatusCode::NOT_FOUND;
const CONFLICT: StatusCode = StatusCode::CONFLICT;

pub(super) fn invitation_id(row: &ContactChatAccess) -> String {
    if !row.group_chat_id.is_empty() {
        return row.group_chat_id.clone();
    }
    request_room_id(
        &row.left_user_id,
        &row.right_user_id,
        row.version,
        row.status == "pending",
    )
}

fn remove(actor: &str) -> Document {
    doc! {"$pull":{"memberIds":actor},"$inc":{"revision":1}}
}

impl Chats<'_> {
    async fn retire(
        &self,
        session: &mut ClientSession,
        row: &ContactChatAccess,
        actor: &str,
        stamp: &str,
    ) -> Result<Option<i64>, StatusCode> {
        let v = row.version.unwrap_or(-1).checked_add(1).ok_or(CONFLICT)?;
        let key = doc! {"_id":&row.id,"version":row.version,"status":&row.status};
        let update = doc! {"$set":{"status":"archived","version":v,"decidedAtIso":stamp},"$unset":{"message":""}};
        let changed = self
            .db
            .collection::<Document>(ContactChatAccess::COLLECTION)
            .update_one(key, update)
            .session(&mut *session)
            .await
            .map_err(storage)?;
        if changed.matched_count == 0 {
            return Err(CONFLICT);
        }
        if row.status != "pending" {
            return Ok(None);
        }
        let peer = if row.left_user_id == row.requested_by {
            &row.right_user_id
        } else {
            &row.left_user_id
        };
        if !row.group_chat_id.is_empty() {
            self.db
                .collection::<Document>(Chat::COLLECTION)
                .update_many(
                    doc! {"id":&row.group_chat_id,"archivedAtIso":null,"pendingMemberIds":peer},
                    doc! {"$pull":{"pendingMemberIds":peer}},
                )
                .session(&mut *session)
                .await
                .map_err(storage)?;
        }
        let left = self.pending_count(session, peer, -1).await?;
        Ok((peer == actor).then_some(left))
    }

    async fn archive(
        &self,
        session: &mut ClientSession,
        actor: &str,
        key: &Bson,
        stamp: &str,
    ) -> Result<(), StatusCode> {
        let old = self
            .db
            .collection::<Document>(Chat::COLLECTION)
            .find_one_and_update(
                doc! {"_id":key,"ownerUserId":actor,"archivedAtIso":null},
                doc! {"$set":{"unread":0,"archivedAtIso":stamp},"$inc":{"revision":1}},
            )
            .projection(doc! {"unread":1})
            .session(&mut *session)
            .await
            .map_err(storage)?;
        let unread = old.as_ref().map_or(0, |row| count(row, "unread"));
        if unread > 0 {
            self.db.collection::<Document>("users").update_one(doc!{"userId":actor},
                doc!{"$inc":{"activities.chats":-unread,"activities.chat.all":-unread,"activities.chat.contacts":-unread}},
            ).session(session).await.map_err(storage)?;
        }
        Ok(())
    }

    pub async fn leave(&self, id: &str) -> Result<Value, StatusCode> {
        let actor =
            nullable(text(self.profile, "accountUserId")).unwrap_or(text(self.profile, "userId"));
        if actor.is_empty() || actor == "anonymousUser" {
            return Err(StatusCode::UNAUTHORIZED);
        }
        let mut session = self.db.client().start_session().await.map_err(storage)?;
        session.start_transaction().await.map_err(storage)?;
        if let Err(status) = self.leave_room(&mut session, id, actor).await {
            let _ = session.abort_transaction().await;
            return Err(status);
        }
        session.commit_transaction().await.map_err(storage)?;
        let owner = self
            .db
            .collection::<Document>("users")
            .find_one(doc! {"userId":actor})
            .projection(doc! {"activities":1})
            .await
            .map_err(storage)?
            .ok_or(MISSING)?;
        let menu = self.menu(&owner);
        Ok(json!({"chats":menu["chats"],"chatCounters":menu["chat"]}))
    }

    async fn leave_room(
        &self,
        session: &mut ClientSession,
        id: &str,
        actor: &str,
    ) -> Result<(), StatusCode> {
        let rooms = self.db.collection::<Document>(Chat::COLLECTION);
        let room = rooms
            .find_one(doc! {"id":id,"channelType":"contact","ownerUserId":actor,"memberIds":actor})
            .session(&mut *session)
            .await
            .map_err(storage)?
            .ok_or(MISSING)?;
        if !text(&room, "archivedAtIso").is_empty() {
            return Ok(());
        }
        let stamp = iso(OffsetDateTime::now_utc());
        let mut keys = Vec::new();
        for field in ["memberIds", "pendingMemberIds"] {
            for peer in profile_strings(&room, field)
                .into_iter()
                .filter(|v| v != actor)
            {
                let key = pair_id(actor, &peer);
                if room.get_bool("contactGroup").unwrap_or(false) {
                    keys.push(format!("{id}:{key}"));
                }
                keys.push(key);
            }
        }
        if !keys.is_empty() {
            let mut rows = self
                .db
                .collection::<ContactChatAccess>(ContactChatAccess::COLLECTION)
                .find(doc! {"_id":{"$in":keys},"status":{"$in":["approved","pending"]}})
                .session(&mut *session)
                .await
                .map_err(storage)?;
            while let Some(row) = rows.next(session).await.transpose().map_err(storage)? {
                if invitation_id(&row) == id
                    && (row.status != "pending" || row.requested_by == actor)
                {
                    self.retire(session, &row, actor, &stamp).await?;
                }
            }
        }
        rooms
            .update_many(
                doc! {"id":id,"ownerUserId":{"$ne":actor},"memberIds":actor,"archivedAtIso":null},
                remove(actor),
            )
            .session(&mut *session)
            .await
            .map_err(storage)?;
        self.archive(session, actor, room.get("_id").ok_or(MISSING)?, &stamp)
            .await
    }

    pub(super) async fn personal_block(
        &self,
        session: &mut ClientSession,
        people: &HashMap<String, Document>,
        actor: &str,
        target: &str,
        block: bool,
    ) -> Result<(Vec<String>, Option<i64>), StatusCode> {
        let owner = people.get(actor).ok_or(MISSING)?;
        let peer = people.get(target);
        let mut hidden = profile_strings(owner, "blockedUserIds");
        let existing = hidden.iter().any(|v| v == target);
        if block
            && !existing
            && peer.is_none_or(|u| owner.get("workspaceGroupId") != u.get("workspaceGroupId"))
        {
            return Err(MISSING);
        }
        let mut pending = None;
        if existing || block {
            let stamp = iso(OffsetDateTime::now_utc());
            let mut ids = [actor, target];
            ids.sort_by(|a, b| a.encode_utf16().cmp(b.encode_utf16()));
            let mut rows = self.db.collection::<ContactChatAccess>(ContactChatAccess::COLLECTION)
                .find(doc!{"leftUserId":ids[0],"rightUserId":ids[1],"eventId":{"$exists":false},"status":{"$in":["approved","pending"]}})
                .session(&mut *session).await.map_err(storage)?;
            while let Some(row) = rows.next(session).await.transpose().map_err(storage)? {
                if row.group_chat_id.is_empty() {
                    let rooms = self.db.collection::<Document>(Chat::COLLECTION);
                    let mut query = doc! {"channelType":"contact","contactGroup":{"$ne":true},"archivedAtIso":null,
                    "$or":[{"id":invitation_id(&row)},{"memberIds":{"$all":[actor,target],"$size":2}}]};
                    let mut other = query.clone();
                    other.extend(doc! {"ownerUserId":target,"memberIds":actor});
                    let mut change = remove(actor);
                    change.insert("$set", doc! {"title":"","avatar":"","lastSenderId":""});
                    rooms
                        .update_many(other, change)
                        .session(&mut *session)
                        .await
                        .map_err(storage)?;
                    query.insert("ownerUserId", actor);
                    let mut copies = rooms
                        .find(query)
                        .projection(doc! {"_id":1})
                        .session(&mut *session)
                        .await
                        .map_err(storage)?;
                    while let Some(room) =
                        copies.next(session).await.transpose().map_err(storage)?
                    {
                        self.archive(session, actor, room.get("_id").ok_or(MISSING)?, &stamp)
                            .await?;
                    }
                } else if row.status == "approved" {
                    continue;
                }
                pending = self.retire(session, &row, actor, &stamp).await?.or(pending);
            }
        }
        if existing != block {
            let update = if block {
                doc! {"$addToSet":{"blockedUserIds":target}}
            } else {
                let matches: Vec<_> = owner
                    .get_array("blockedUserIds")
                    .into_iter()
                    .flatten()
                    .filter_map(Bson::as_str)
                    .filter(|v| v.trim() == target)
                    .collect();
                doc! {"$pull":{"blockedUserIds":{"$in":matches}}}
            };
            let updated = self
                .db
                .collection::<Document>("users")
                .find_one_and_update(doc! {"userId":actor}, update)
                .projection(doc! {"blockedUserIds":1})
                .return_document(ReturnDocument::After)
                .session(&mut *session)
                .await
                .map_err(storage)?
                .ok_or(MISSING)?;
            hidden = profile_strings(&updated, "blockedUserIds");
        }
        let hide = block
            || peer.is_some_and(|p| {
                profile_strings(p, "blockedUserIds")
                    .iter()
                    .any(|v| v == actor)
            });
        let recipient = nullable(text(owner, "accountUserId")).unwrap_or(actor);
        self.hide_sender(session, recipient, target, hide).await?;
        let recipient = peer
            .and_then(|p| nullable(text(p, "accountUserId")))
            .unwrap_or(target);
        self.hide_sender(session, recipient, actor, hide).await?;
        Ok((hidden, pending))
    }

    async fn hide_sender(
        &self,
        session: &mut ClientSession,
        recipient: &str,
        sender: &str,
        hide: bool,
    ) -> Result<(), StatusCode> {
        let rows = self.db.collection::<Document>("userNotifications");
        let update = if hide {
            doc! {"$set":{"hiddenByBlock":true}}
        } else {
            doc! {"$unset":{"hiddenByBlock":""}}
        };
        let result = rows
            .update_many(
                doc! {"recipientUserId":recipient,"senderUserId":sender},
                update,
            )
            .session(&mut *session)
            .await
            .map_err(storage)?;
        if result.modified_count > 0 {
            let total = rows.count_documents(doc!{"recipientUserId":recipient,"hiddenByBlock":{"$ne":true},"readAtIso":null})
                .session(&mut *session).await.map_err(storage)?;
            self.db
                .collection::<Document>("users")
                .update_one(
                    doc! {"userId":recipient},
                    doc! {"$set":{"activities.notifications":total as i64}},
                )
                .session(session)
                .await
                .map_err(storage)?;
        }
        Ok(())
    }
}
