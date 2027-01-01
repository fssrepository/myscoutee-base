use super::{
    chat::{Chats, owner_key, request_room_id},
    chat_access::available_peer,
    contact_permission::pair_id,
};
use crate::{
    common::{iso, parse_instant},
    domain::{
        accounts::{count, profile_strings},
        chat::{Chat, ChatDirectory, ContactChatAccess, Directory, mapper::chat::text},
    },
};
use axum::http::StatusCode;
use mongodb::{
    ClientSession,
    bson::{Bson, Document, doc},
    error::{Error, ErrorKind, WriteFailure},
    options::ReturnDocument,
};
use serde::Deserialize;
use serde_json::Value;
use std::collections::{HashMap, HashSet};
use time::OffsetDateTime;

const STORAGE: StatusCode = StatusCode::SERVICE_UNAVAILABLE;
const CONFLICT: StatusCode = StatusCode::CONFLICT;

#[derive(Default, Deserialize)]
#[serde(default, rename_all = "camelCase")]
pub(crate) struct Command {
    action: String,
    version: Option<i64>,
    message: String,
    group_chat_id: String,
}

fn decision(
    current: Option<&ContactChatAccess>,
    actor: &str,
    command: &Command,
) -> Result<Option<ContactChatAccess>, StatusCode> {
    let action = command.action.trim();
    if action == "request" && !command.group_chat_id.is_empty() {
        return Err(StatusCode::BAD_REQUEST);
    }
    if current.is_some_and(|r| !r.event_id.is_empty()) {
        return Err(CONFLICT);
    }
    let now = iso(OffsetDateTime::now_utc());
    match action {
        "request" => {
            if current.is_some_and(|r| !matches!(r.status.as_str(), "rejected" | "archived")) {
                return Ok(None);
            }
            let message = command.message.trim();
            if message.encode_utf16().count() > 160 {
                return Err(StatusCode::BAD_REQUEST);
            }
            Ok(Some(ContactChatAccess {
                status: "pending".into(),
                requested_by: actor.into(),
                requested_at_iso: now,
                message: message.into(),
                ..Default::default()
            }))
        }
        action @ ("approve" | "reject") => {
            let row = current.ok_or(StatusCode::FORBIDDEN)?;
            if row.requested_by == actor || row.group_chat_id != command.group_chat_id {
                return Err(StatusCode::FORBIDDEN);
            }
            let status = if action == "approve" {
                "approved"
            } else {
                "rejected"
            };
            if row.status == status {
                return Ok(None);
            }
            if row.status != "pending" || row.version.is_none() || command.version != row.version {
                return Err(CONFLICT);
            }
            Ok(Some(ContactChatAccess {
                status: status.into(),
                decided_at_iso: Some(now),
                ..row.clone()
            }))
        }
        _ => Err(StatusCode::BAD_REQUEST),
    }
}

pub(super) fn storage(err: Error) -> StatusCode {
    if err.contains_label("TransientTransactionError")
        || matches!(err.kind.as_ref(), ErrorKind::Write(WriteFailure::WriteError(e)) if e.code == 11000)
    {
        CONFLICT
    } else {
        STORAGE
    }
}

enum Change {
    Decision(ContactChatAccess, Option<i64>),
    Block(Vec<String>, Option<i64>),
}

impl Chats<'_> {
    pub(crate) async fn change_access(
        &self,
        target: &str,
        command: Command,
    ) -> Result<Value, StatusCode> {
        let actor = text(self.profile, "userId");
        if actor.is_empty() || actor == "anonymousUser" {
            return Err(StatusCode::UNAUTHORIZED);
        }
        if target.is_empty() || target == actor {
            return Err(StatusCode::NOT_FOUND);
        }
        let mut session = self.db.client().start_session().await.map_err(storage)?;
        session.start_transaction().await.map_err(storage)?;
        let change = match self
            .write_access(&mut session, actor, target, &command)
            .await
        {
            Ok(result) => result,
            Err(status) => {
                let _ = session.abort_transaction().await;
                return Err(status);
            }
        };
        session.commit_transaction().await.map_err(storage)?;
        let (row, pending) = match change {
            Change::Block(hidden, pending) => {
                return self.access_snapshot(None, pending, Some(hidden)).await;
            }
            Change::Decision(row, pending) => (row, pending),
        };
        let room = match row.status.as_str() {
            "approved" if row.group_chat_id.is_empty() => self.direct_chat(actor, target).await?,
            "approved" => Directory(self.db)
                .find_by_owner_user_id_and_chat_id(actor, &row.group_chat_id)
                .await
                .map_err(|_| STORAGE)?,
            "pending" if row.requested_by == actor => {
                let id = request_room_id(&row.left_user_id, &row.right_user_id, row.version, true);
                Directory(self.db)
                    .find_by_owner_user_id_and_chat_id(actor, &id)
                    .await
                    .map_err(|_| STORAGE)?
            }
            _ => None,
        };
        self.access_snapshot(room, pending, None).await
    }

    async fn write_access(
        &self,
        session: &mut ClientSession,
        actor: &str,
        target: &str,
        command: &Command,
    ) -> Result<Change, StatusCode> {
        let users = self.db.collection::<Document>("users");
        let mut cursor = users
            .find(doc! {"userId":{"$in":[actor,target]}})
            .projection(
                doc! {"userId":1, "name":1, "gender":1, "initials":1, "blockedUserIds":1,
                "profileStatus":1, "deletedAtIso":1, "workspaceGroupId":1,"accountUserId":1},
            )
            .session(&mut *session)
            .await
            .map_err(storage)?;
        let mut people = HashMap::new();
        while let Some(u) = cursor.next(session).await.transpose().map_err(storage)? {
            people.insert(text(&u, "userId").to_string(), u);
        }
        if matches!(command.action.trim(), "block" | "unblock") {
            let (hidden, count) = self
                .personal_block(
                    session,
                    &people,
                    actor,
                    target,
                    command.action.trim() == "block",
                )
                .await?;
            return Ok(Change::Block(hidden, count));
        }
        if people.len() != 2 || !available_peer(&people[actor], &people[target]) {
            return Err(StatusCode::NOT_FOUND);
        }
        let mut id = pair_id(actor, target);
        if !command.group_chat_id.is_empty() {
            id = format!("{}:{id}", command.group_chat_id);
        }
        let access = self
            .db
            .collection::<ContactChatAccess>(ContactChatAccess::COLLECTION);
        let current = access
            .find_one(doc! {"_id":&id})
            .session(&mut *session)
            .await
            .map_err(storage)?;
        let Some(mut row) = decision(current.as_ref(), actor, command)? else {
            return Ok(Change::Decision(current.ok_or(CONFLICT)?, None));
        };
        let mut ids = [actor, target];
        ids.sort_by(|a, b| a.encode_utf16().cmp(b.encode_utf16()));
        row.id = id;
        row.left_user_id = ids[0].into();
        row.right_user_id = ids[1].into();
        if let Some(old) = current {
            let previous = old.version.ok_or(CONFLICT)?;
            row.version = Some(previous.checked_add(1).ok_or(CONFLICT)?);
            let result = access
                .replace_one(doc! {"_id":&row.id,"version":previous}, &row)
                .session(&mut *session)
                .await
                .map_err(storage)?;
            if result.matched_count != 1 {
                return Err(CONFLICT);
            }
        } else {
            row.version = Some(0);
            access
                .insert_one(&row)
                .session(&mut *session)
                .await
                .map_err(storage)?;
        }
        self.apply_invitation(session, &row, &people).await?;
        let pending = row.status == "pending";
        let owner = if pending { target } else { actor };
        let delta = if pending { 1 } else { -1 };
        let count = self.pending_count(session, owner, delta).await?;
        self.notify_access(session, actor, target, &row).await.map_err(|_| STORAGE)?;
        Ok(Change::Decision(row, (!pending).then_some(count)))
    }

    pub(super) async fn pending_count(
        &self,
        session: &mut ClientSession,
        owner: &str,
        delta: i32,
    ) -> Result<i64, StatusCode> {
        let users = self.db.collection::<Document>("users");
        let next = doc! {"$add":[{"$ifNull":["$contactRequestsPending",0]},delta]};
        let updated = users
            .find_one_and_update(
                doc! {"userId":owner},
                vec![doc! {"$set":{"contactRequestsPending":{"$max":[0,next]}}}],
            )
            .projection(doc! {"_id":0,"contactRequestsPending":1})
            .return_document(ReturnDocument::After)
            .session(session)
            .await
            .map_err(storage)?
            .ok_or(STORAGE)?;
        Ok(count(&updated, "contactRequestsPending"))
    }

    async fn apply_invitation(
        &self,
        session: &mut ClientSession,
        row: &ContactChatAccess,
        users: &HashMap<String, Document>,
    ) -> Result<(), StatusCode> {
        let creator = row.requested_by.as_str();
        let peer = if row.left_user_id == creator {
            row.right_user_id.as_str()
        } else {
            row.left_user_id.as_str()
        };
        let pending = row.status == "pending";
        let id = if row.group_chat_id.is_empty() {
            request_room_id(&row.left_user_id, &row.right_user_id, row.version, pending)
        } else {
            row.group_chat_id.clone()
        };
        let rooms = self.db.collection::<Document>(Chat::COLLECTION);
        let sent = &row.requested_at_iso;
        let mut fields = doc! {"id":&id,"channelType":"contact","contactGroup":false,"dateIso":sent,
        "unread":0,"revision":1i64,"lastMessage":"","lastSenderId":""};
        let key = owner_key(creator, &id);
        if pending {
            let user = &users[peer];
            fields.extend(
                doc! {"ownerUserId":creator,"memberIds":[creator],"createdBy":creator,
                "createdAtIso":sent,"title":text(user,"name"),"avatar":text(user,"initials")},
            );
            if !row.message.is_empty() {
                let mid = format!("{id}-request");
                let sender = &users[creator];
                let name = text(sender, "name");
                let time = parse_instant(sent).ok_or(STORAGE)?;
                let hour = (time.hour() + 11) % 12 + 1;
                let label = format!(
                    "{hour}:{:02} {}",
                    time.minute(),
                    if time.hour() < 12 { "AM" } else { "PM" }
                );
                let msg = doc! {"chatId":&id,"id":&mid,"clientId":"","sender":if name.is_empty(){creator}else{name},
                "senderAvatar":{"id":creator,"initials":text(sender,"initials"),"gender":text(sender,"gender")},
                "text":&row.message,"sentAtIso":sent,"time":label,"mine":false,
                "attachments":[],"reactions":[],"readBy":[],"messageSenderUserIds":[creator],"messageReadByUserIds":[]};
                self.db
                    .collection::<Document>("chatMessages")
                    .update_one(
                        doc! {"_id":crate::domain::chat::message_id(&id, &mid)},
                        doc! {"$setOnInsert":msg},
                    )
                    .upsert(true)
                    .session(&mut *session)
                    .await
                    .map_err(storage)?;
                fields.extend(
                    doc! {"lastMessageId":mid,"lastSenderId":creator,"lastMessage":&row.message},
                );
            }
            rooms
                .update_one(
                    doc! {"_id":key},
                    doc! {"$setOnInsert":fields,"$addToSet":{"pendingMemberIds":peer}},
                )
                .upsert(true)
                .session(session)
                .await
                .map_err(storage)?;
            return Ok(());
        }
        let pending_rows = doc! {"id":&id,"archivedAtIso":null,"pendingMemberIds":peer};
        let remove = doc! {"$pull":{"pendingMemberIds":peer}};
        if row.status == "rejected" {
            rooms
                .update_many(pending_rows, remove)
                .session(session)
                .await
                .map_err(storage)?;
            return Ok(());
        }
        let mut room = rooms.find_one_and_update(
                doc!{"_id":key,"channelType":"contact","archivedAtIso":null},
                doc!{"$addToSet":{"memberIds":peer},"$pull":{"pendingMemberIds":peer},"$inc":{"revision":1}})
            .return_document(ReturnDocument::After).session(&mut *session).await.map_err(storage)?.ok_or(CONFLICT)?;
        let group = !row.group_chat_id.is_empty() || room.get_bool("contactGroup").unwrap_or(false);
        let members = profile_strings(&room, "memberIds");
        if group {
            let excluded: HashSet<_> = profile_strings(&users[peer], "blockedUserIds")
                .into_iter()
                .collect();
            let mut cursor = self
                .db
                .collection::<Document>("users")
                .find(doc! {"userId":{"$in":&members}})
                .projection(doc! {"userId":1,"blockedUserIds":1})
                .session(&mut *session)
                .await
                .map_err(storage)?;
            while let Some(u) = cursor.next(session).await.transpose().map_err(storage)? {
                if excluded.contains(text(&u, "userId"))
                    || profile_strings(&u, "blockedUserIds")
                        .iter()
                        .any(|id| id == peer)
                {
                    return Err(CONFLICT);
                }
            }
            if !room.get_bool("contactGroup").unwrap_or(false) {
                let creation = doc! {"contactGroup":true,"groupCreatedBy":creator,"groupCreatedAtIso":row.decided_at_iso.as_deref()};
                rooms
                    .update_many(
                        doc! {"id":&id,"archivedAtIso":null},
                        doc! {"$set":creation.clone()},
                    )
                    .session(&mut *session)
                    .await
                    .map_err(storage)?;
                room.extend(creation);
            }
        }
        let mut state = doc! {"memberIds":members,"invitedByUserId":creator,"invitedAtIso":sent};
        for key in ["dateIso", "lastMessageId", "lastMessage", "lastSenderId"] {
            state.insert(key, text(&room, key));
        }
        if group {
            state.insert(
                "pendingMemberIds",
                profile_strings(&room, "pendingMemberIds"),
            );
        }
        fields.extend(state.clone());
        fields.extend(
            doc! {"ownerUserId":peer,"contactGroup":group,"title":text(&users[creator],"name"),
            "avatar":text(&users[creator],"initials")},
        );
        for key in [
            "createdBy",
            "createdAtIso",
            "groupCreatedBy",
            "groupCreatedAtIso",
        ] {
            if let Some(Bson::String(value)) = room.get(key) {
                fields.insert(key, value);
            }
        }
        let target = owner_key(peer, &id);
        rooms
            .update_one(doc! {"_id":&target}, doc! {"$setOnInsert":fields})
            .upsert(true)
            .session(&mut *session)
            .await
            .map_err(storage)?;
        if group {
            rooms
                .update_one(
                    doc! {"_id":target,"archivedAtIso":{"$ne":null}},
                    doc! {"$set":state,"$unset":{"archivedAtIso":""},"$inc":{"revision":1}},
                )
                .session(&mut *session)
                .await
                .map_err(storage)?;
            rooms
                .update_many(
                    doc! {"id":&id,"archivedAtIso":null,"memberIds":{"$ne":peer}},
                    doc! {"$addToSet":{"memberIds":peer},"$inc":{"revision":1}},
                )
                .session(&mut *session)
                .await
                .map_err(storage)?;
            rooms
                .update_many(pending_rows, remove)
                .session(session)
                .await
                .map_err(storage)?;
        }
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn pending() -> ContactChatAccess {
        ContactChatAccess {
            requested_by: "peer".into(), status: "pending".into(), version: Some(3),
            message: "Hello".into(), requested_at_iso: "earlier".into(),
            ..Default::default()
        }
    }

    fn command(action: &str) -> Command {
        Command { action: action.into(), version: Some(3), ..Default::default() }
    }

    #[test]
    fn direct_request_length_and_retries() {
        for message in ["á".repeat(160), "🌍".repeat(80)] {
            let mut request = Command { message: format!(" {message} "), ..command(" request ") };
            let draft = decision(None, "me", &request).unwrap().unwrap();
            assert_eq!(draft.requested_by, "me");
            assert_eq!(draft.status, "pending");
            assert_eq!(draft.message, message);
            assert!(!draft.requested_at_iso.is_empty());
            request.message = message + "a";
            assert_eq!(decision(None, "me", &request).err(), Some(StatusCode::BAD_REQUEST));
        }
        for status in ["pending", "approved", "rejected", "archived"] {
            let row = ContactChatAccess { status: status.into(), ..pending() };
            let draft = decision(Some(&row), "me", &command("request")).unwrap();
            if matches!(status, "pending" | "approved") {
                assert!(draft.is_none());
            } else {
                assert!(draft.unwrap().message.is_empty());
            }
        }
    }

    #[test]
    fn decisions_preserve_the_request_and_ignore_duplicates() {
        let row = ContactChatAccess { group_chat_id: "room".into(), ..pending() };
        for (action, status) in [("approve", "approved"), ("reject", "rejected")] {
            let cmd = Command { group_chat_id: "room".into(), ..command(action) };
            let result = decision(Some(&row), "me", &cmd).unwrap().unwrap();
            assert_eq!(result.status, status);
            assert_eq!(result.message, row.message);
            assert_eq!(result.requested_at_iso, row.requested_at_iso);
            assert_eq!(result.requested_by, row.requested_by);
            assert!(result.decided_at_iso.is_some());
            assert!(decision(Some(&result), "me", &cmd).unwrap().is_none());
        }
    }

    #[test]
    fn rejects_invalid_targets_and_outdated_versions() {
        let event = ContactChatAccess { event_id: "event".into(), ..pending() };
        let row = pending();
        let grouped = |action| Command { group_chat_id: "room".into(), ..command(action) };
        let approve = command("approve");
        fn reject(current: Option<&ContactChatAccess>, cmd: &Command, status: StatusCode) {
            assert_eq!(decision(current, "me", cmd).err(), Some(status));
        }
        reject(Some(&event), &grouped("request"), StatusCode::BAD_REQUEST);
        reject(Some(&event), &approve, CONFLICT);
        reject(None, &command("invalid"), StatusCode::BAD_REQUEST);
        reject(None, &approve, StatusCode::FORBIDDEN);
        let own = ContactChatAccess { requested_by: "me".into(), ..pending() };
        reject(Some(&own), &approve, StatusCode::FORBIDDEN);
        reject(Some(&row), &grouped("approve"), StatusCode::FORBIDDEN);
        let archived = ContactChatAccess { status: "archived".into(), ..pending() };
        reject(Some(&archived), &approve, CONFLICT);
        let unversioned = ContactChatAccess { version: None, ..pending() };
        reject(Some(&unversioned), &approve, CONFLICT);
        for version in [None, Some(2)] {
            let cmd = Command { version, ..command("reject") };
            assert_eq!(decision(Some(&row), "me", &cmd).err(), Some(CONFLICT));
        }
    }
}
