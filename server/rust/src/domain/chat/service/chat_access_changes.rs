use super::{
    chat::{Chats, owner_key, request_room_id},
    chat_access::available_peer,
    contact_permission::pair_id,
};
use crate::{
    common::{distinct_ids, iso, parse_instant},
    domain::{
        accounts::{count, profile_strings},
        chat::{Chat, ContactChatAccess, mapper::chat::text},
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
    Decision(Option<i64>),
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
        match change {
            Change::Block(hidden, pending) => self.access_snapshot(None, pending, Some(hidden)).await,
            Change::Decision(pending) => {
                let selected = matches!(command.action.trim(), "request" | "approve")
                    .then_some((target, command.group_chat_id.as_str()));
                self.access_snapshot(selected, pending, None).await
            }
        }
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
        if matches!(command.action.as_str(), "block" | "unblock") {
            let (hidden, count) = self
                .personal_block(
                    session,
                    &people,
                    actor,
                    target,
                    command.action == "block",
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
            return Ok(Change::Decision(None));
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
        Ok(Change::Decision((!pending).then_some(count)))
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
        let mut members = profile_strings(&room, "memberIds");
        if group {
            let mut copies = rooms
                .find(doc! {"id": &id, "archivedAtIso": null})
                .projection(doc! {"memberIds": 1})
                .session(&mut *session)
                .await
                .map_err(storage)?;
            while let Some(copy) = copies.next(session).await.transpose().map_err(storage)? {
                members.extend(profile_strings(&copy, "memberIds"));
            }
            members = distinct_ids(members.iter().map(String::as_str));
        }
        if group || members.len() > 2 {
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
            if group && !room.get_bool("contactGroup").unwrap_or(false) {
                let creation = doc! {"contactGroup":true,"groupCreatedBy":creator,"groupCreatedAtIso":row.decided_at_iso.as_deref()};
                rooms
                    .update_many(
                        doc! {"id":&id,"archivedAtIso":null,"contactGroup":{"$ne":true}},
                        doc! {"$set":creation.clone()},
                    )
                    .session(&mut *session)
                    .await
                    .map_err(storage)?;
                room.extend(creation);
            }
        }
        let mut state = doc! {"memberIds":&members,"invitedByUserId":creator,"invitedAtIso":sent};
        for key in ["dateIso", "lastMessageId", "lastMessage", "lastSenderId", "lastSubjectUserId"] {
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
        let saved = rooms
            .update_one(doc! {"_id":&target}, doc! {"$setOnInsert":fields})
            .upsert(true)
            .session(&mut *session)
            .await
            .map_err(storage)?;
        if group {
            if saved.matched_count > 0 {
                rooms
                    .update_one(
                        doc! {"_id":target,"archivedAtIso":{"$ne":null}},
                        doc! {"$set":state,"$unset":{"archivedAtIso":""},"$inc":{"revision":1}},
                    )
                    .session(&mut *session)
                    .await
                    .map_err(storage)?;
            }
            rooms
                .update_many(
                    doc! {"id":&id,"archivedAtIso":null,"memberIds":{"$not":{"$all":&members}}},
                    doc! {"$set":{"contactGroup":true},"$addToSet":{"memberIds":{"$each":members}},"$inc":{"revision":1}},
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
    use super::super::test_support::{chats, unchanged, update, updated};
    use crate::{common::redis::Client, mongo_test::{Mongo, cursor}};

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

    fn pair() -> Document {
        cursor("users", vec![doc! {"userId":"a","name":"Alice"}, doc! {"userId":"b","name":"Bob"}])
    }

    fn access(group: &str) -> Document {
        cursor("chatAccess", vec![doc! {
            "_id":"pair","status":"pending","version":3,"groupChatId":group,
            "requestedBy":"a","requestedAtIso":"2026-01-03T08:00:00Z"
        }])
    }

    fn finish() -> [Document; 4] {
        [
            doc! {"ok":1,"value":{"contactRequestsPending":3}},
            // The recipient blocked the sender before notification delivery.
            cursor("users", vec![doc! {"userId":"a","blockedUserIds":["b"]}]),
            doc! {"ok":1},
            cursor("chatAccess", vec![]),
        ]
    }

    async fn change(replies: Vec<Document>, cmd: Command) -> (Result<Value, StatusCode>, Vec<Document>) {
        let mongo = Mongo::new(replies).await;
        let redis = Client::new("127.0.0.1:0").unwrap();
        let owner = doc! {"userId":"b"};
        let result = chats(&mongo, &owner, &redis).change_access("a", cmd).await;
        (result, mongo.commands())
    }

    fn fields(command: &Document) -> &Document {
        update(command).get_document("u").unwrap().get_document("$setOnInsert").unwrap()
    }

    #[tokio::test]
    async fn merges_active_members_and_restores_only_archived_copies() {
        for existing in [false, true] {
            let mut room = doc! {"memberIds":["a","b"],"contactGroup":existing,"createdBy":"c","lastMessage":"Third","lastSubjectUserId":"c"};
            if existing {
                room.extend(doc! {"groupCreatedBy":"c","pendingMemberIds":["e"]});
            }
            let mut replies = vec![
                pair(), access("g"), updated(), doc! {"ok":1,"value":room},
                cursor("chats", vec![doc! {"memberIds":["c","a"]}, doc! {"memberIds":[" d ","","c"]}, doc! {}]),
                cursor("users", vec![doc! {"userId":"c","blockedUserIds":["other"]}]),
                updated(), if existing { updated() } else { unchanged() }, updated(), updated(),
            ];
            replies.extend(finish());
            let cmd = Command { group_chat_id: "g".into(), ..command("approve") };
            let (result, calls) = change(replies, cmd).await;
            assert_eq!(result.unwrap()["pendingCount"], 3);
            assert_eq!(calls[4].get_document("filter").unwrap(), &doc! {"id":"g","archivedAtIso":null});
            let ids = vec!["a", "b", "c", "d"];
            assert_eq!(calls[5].get_document("filter").unwrap(), &doc! {"userId":{"$in":&ids}});
            let saved = fields(&calls[if existing { 6 } else { 7 }]);
            assert_eq!(profile_strings(saved, "memberIds"), ids);
            assert_eq!(text(saved, "groupCreatedBy"), if existing { "c" } else { "a" });
            assert_eq!(text(saved, "lastMessage"), "Third");
            assert_eq!(text(saved, "lastSubjectUserId"), "c");
            if existing {
                assert_eq!(profile_strings(saved, "pendingMemberIds"), ["e"]);
                let restore = update(&calls[7]);
                assert_eq!(restore.get_document("q").unwrap().get_document("archivedAtIso").unwrap(), &doc! {"$ne":null});
                assert!(!restore.get_document("u").unwrap().get_document("$set").unwrap().contains_key("unread"));
            } else {
                assert_eq!(update(&calls[6]).get_document("q").unwrap().get_document("contactGroup").unwrap(), &doc! {"$ne":true});
            }
            assert_eq!(update(&calls[8]).get_document("u").unwrap().get_document("$addToSet").unwrap(),
                &doc! {"memberIds":{"$each":&ids}});
            assert_eq!(update(&calls[9]).get_document("u").unwrap(), &doc! {"$pull":{"pendingMemberIds":"b"}});
            assert!(calls[12].contains_key("commitTransaction"));
        }
    }

    #[tokio::test]
    async fn direct_request_message_and_decisions_keep_the_same_room() {
        for message in ["", " Hello "] {
            let mut replies = vec![pair(), cursor("chatAccess", vec![]), doc! {"ok":1,"n":1}];
            if !message.is_empty() {
                replies.push(updated());
            }
            replies.push(updated());
            replies.extend(finish());
            let (result, calls) = change(replies, Command { message: message.into(), ..command("request") }).await;
            assert!(result.is_ok(), "{result:?}");
            let saved = fields(&calls[if message.is_empty() { 3 } else { 4 }]);
            assert_eq!(text(saved, "id"), "c-contact-YQpi.1");
            assert_eq!(text(saved, "title"), "Alice");
            assert_eq!(profile_strings(saved, "memberIds"), ["b"]);
            if !message.is_empty() {
                let opening = fields(&calls[3]);
                assert_eq!(text(opening, "sender"), "Bob");
                assert_eq!(text(opening, "text"), "Hello");
                assert_eq!(text(opening, "id"), text(saved, "lastMessageId"));
            }
        }
        let mut replies = vec![pair(), access(""), updated(),
            doc! {"ok":1,"value":{"memberIds":["a","b"],"lastMessage":"Third"}}, updated()];
        replies.extend(finish());
        let (result, calls) = change(replies, command("approve")).await;
        assert_eq!(result.unwrap()["pendingCount"], 3);
        assert_eq!(text(fields(&calls[4]), "id"), "c-contact-YQpi.4");
        assert_eq!(text(fields(&calls[4]), "lastMessage"), "Third");
        let mut replies = vec![pair(), access(""), updated(), updated()];
        replies.extend(finish());
        let (result, calls) = change(replies, command("reject")).await;
        assert_eq!(result.unwrap()["pendingCount"], 3);
        assert_eq!(update(&calls[3]).get_document("u").unwrap(), &doc! {"$pull":{"pendingMemberIds":"b"}});
    }

    #[tokio::test]
    async fn aborts_on_unavailable_or_blocked_members_and_conflicting_updates() {
        for (mut replies, status) in [
            (vec![cursor("users", vec![])], StatusCode::NOT_FOUND),
            (vec![cursor("users", vec![doc! {"userId":"a","blockedUserIds":["b"]}, doc! {"userId":"b"}])], StatusCode::NOT_FOUND),
            (vec![pair(), access(""), unchanged()], CONFLICT),
            (vec![pair(), access(""), updated(), doc! {"ok":1,"value":null}], CONFLICT),
            (vec![pair(), access(""), updated(), doc! {"ok":1,"value":{"memberIds":["a","b","c"]}},
                cursor("users", vec![doc! {"userId":"c","blockedUserIds":["b"]}])], CONFLICT),
            (vec![cursor("users", vec![doc! {"userId":"a"}, doc! {"userId":"b","blockedUserIds":["c"]}]),
                access(""), updated(), doc! {"ok":1,"value":{"memberIds":["a","b"],"contactGroup":true}},
                cursor("chats", vec![doc! {"memberIds":["c"]}]), cursor("users", vec![doc! {"userId":"c"}])], CONFLICT),
            (vec![doc! {"ok":0,"code":2,"errmsg":"read failed"}], STORAGE),
            (vec![doc! {"ok":0,"code":112,"errorLabels":["TransientTransactionError"],"errmsg":"conflict"}], CONFLICT),
        ] {
            replies.push(doc! {"ok":1});
            let (result, calls) = change(replies, command("approve")).await;
            assert_eq!(result, Err(status));
            assert!(calls.last().unwrap().contains_key("abortTransaction"));
        }
    }

    #[tokio::test]
    async fn anonymous_self_and_repeat_requests_do_not_write() {
        let redis = Client::new("127.0.0.1:0").unwrap();
        let mongo = Mongo::new(vec![]).await;
        for (actor, target, status) in [
            ("", "b", StatusCode::UNAUTHORIZED), ("anonymousUser", "b", StatusCode::UNAUTHORIZED),
            ("b", "b", StatusCode::NOT_FOUND), ("b", "", StatusCode::NOT_FOUND),
        ] {
            let profile = doc! {"userId":actor};
            assert_eq!(chats(&mongo, &profile, &redis).change_access(target, command("request")).await, Err(status));
        }
        assert!(mongo.commands().is_empty());
        let replies = vec![pair(), access(""), doc! {"ok":1}, cursor("chatAccess", vec![])];
        let (result, calls) = change(replies, command("request")).await;
        assert!(result.is_ok());
        assert!(calls[2].contains_key("commitTransaction"));
    }

    #[tokio::test]
    async fn distinguishes_duplicate_keys_from_other_write_failures() {
        for (code, status) in [(11000, CONFLICT), (121, STORAGE)] {
            let replies = vec![pair(), cursor("chatAccess", vec![]),
                doc! {"ok":1,"n":0,"writeErrors":[{"index":0,"code":code,"errmsg":"write error"}]}, doc! {"ok":1}];
            let (result, calls) = change(replies, command("request")).await;
            assert_eq!(result, Err(status));
            assert!(calls.last().unwrap().contains_key("abortTransaction"));
        }
    }

    #[tokio::test]
    async fn direct_room_with_extra_members_checks_blocks_without_group_conversion() {
        let mut replies = vec![pair(), access(""), updated(),
            doc! {"ok":1,"value":{"memberIds":["a","b","c"]}},
            cursor("users", vec![doc! {"userId":"c"}]), updated()];
        replies.extend(finish());
        let (result, calls) = change(replies, command("approve")).await;
        assert!(result.is_ok());
        assert!(!fields(&calls[5]).get_bool("contactGroup").unwrap());
    }

    #[tokio::test]
    async fn opening_message_uses_fallback_name_and_utc_clock() {
        let redis = Client::new("127.0.0.1:0").unwrap();
        let owner = doc! {"userId":"peer"};
        let users = HashMap::from([("peer".into(), owner.clone()), ("me".into(), doc! {"userId":"me"})]);
        for (stamp, time) in [("2026-01-03T00:01:00Z", "12:01 AM"), ("2026-01-03T13:02:00Z", "1:02 PM")] {
            let mongo = Mongo::new(vec![updated(), updated()]).await;
            let mut session = mongo.db.client().start_session().await.unwrap();
            let row = ContactChatAccess {
                left_user_id: "me".into(), right_user_id: "peer".into(), requested_at_iso: stamp.into(), ..pending()
            };
            chats(&mongo, &owner, &redis).apply_invitation(&mut session, &row, &users).await.unwrap();
            let calls = mongo.commands();
            assert_eq!(text(fields(&calls[0]), "sender"), "peer");
            assert_eq!(text(fields(&calls[0]), "time"), time);
        }
    }
}
