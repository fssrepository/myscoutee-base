use super::chat::{Chats, Snapshot, owner_key};
use crate::{
    common::{distinct_ids, iso, name_uuid},
    domain::{
        access::access_control::allows,
        administration::{AdminTelemetryEvent, service::admin_telemetry},
        chat::{
            Chat, ChatAvatarRecord, ChatMessage, ChatMessageReactionRecord, ChatMessageReplyRecord, MessageRequest,
            Permissions,
            mapper::{
                chat::{nullable, text, unread},
                chat_message as mapper,
            },
            message_id,
            repository::queries,
        },
    },
};
use axum::http::StatusCode;
use mongodb::{
    bson::{self, Document, doc},
    error::{ErrorKind, WriteFailure},
};
use serde_json::Value;
use std::collections::HashSet;
use time::OffsetDateTime;
use uuid::Uuid;

const STORAGE: StatusCode = StatusCode::SERVICE_UNAVAILABLE;
const BAD: StatusCode = StatusCode::BAD_REQUEST;
const DENIED: StatusCode = StatusCode::FORBIDDEN;

fn message_version(message: &ChatMessage) -> Document {
    let mut version = doc! {"_id": &message.mongo_id, "chatId": &message.chat_id};
    for (field, value) in [("editedAtIso", &message.edited_at_iso), ("deletedAtIso", &message.deleted_at_iso)] {
        if value.is_empty() {
            version.insert(field, doc! {"$in": [null, ""]});
        } else {
            version.insert(field, value);
        }
    }
    if let Some(reply) = &message.reply_to {
        version.insert("replyTo.text", &reply.text);
    }
    version
}

// Store only the reference until purge can see the new reply.
fn stage_reply(message: &mut ChatMessage) -> Option<String> {
    let reply = message.reply_to.take()?;
    let id = nullable(&reply.id)?.to_owned();
    message.reply_to = Some(ChatMessageReplyRecord { id, ..Default::default() });
    Some(reply.text)
}

fn redact_reply(reply: &mut ChatMessageReplyRecord) {
    reply.sender_id.clear();
    reply.subject_user_id.clear();
    reply.sender = super::chat_privacy::DELETED_SENDER.into();
    reply.text = super::chat_privacy::UNAVAILABLE_QUOTE.into();
}

#[derive(Clone, Copy, PartialEq)]
enum Change {
    Edit,
    Delete,
    Pin,
    Reaction,
    Attachments,
}

fn policy(action: &str) -> Result<(&'static str, Option<Change>), StatusCode> {
    match action {
        "send" => Ok(("chat.message.create", None)),
        "edit" => Ok(("chat.message.edit", Some(Change::Edit))),
        "delete" => Ok(("chat.message.delete", Some(Change::Delete))),
        "pin" => Ok(("chat.message.pin", Some(Change::Pin))),
        "reaction" => Ok(("chat.reaction.manage", Some(Change::Reaction))),
        "attachments" => Ok(("chat.attachment.add", Some(Change::Attachments))),
        _ => Err(StatusCode::NOT_FOUND),
    }
}

impl Chats<'_> {
    pub async fn write_message(
        &self,
        id: &str,
        key: &str,
        action: &str,
        subject: &str,
        client: &str,
        mut req: MessageRequest,
    ) -> Result<Value, StatusCode> {
        let (policy, change) = policy(action)?;
        let mut attachments = req.normalize();
        let key = key.trim();
        let client = client.trim();
        if (change.is_some() && key.is_empty())
            || (req.text.is_empty()
                && (change == Some(Change::Edit) || (change.is_none() && attachments.is_empty())))
        {
            return Err(BAD);
        }
        let mut snap = self.require(id).await.map_err(|e| {
            if e == StatusCode::NOT_FOUND {
                DENIED
            } else {
                e
            }
        })?;
        let u = &snap.actor;
        let actor = text(u, "userId").to_owned();
        let id = snap.chat().chat_id.clone();
        let subject = if subject.trim().is_empty() || subject.trim() == text(self.profile, "userId")
        {
            actor.as_str()
        } else {
            subject.trim()
        };
        if !allows(
            self.db,
            policy,
            &actor,
            subject,
            &id,
            &[("actorCanAccessChat", true)],
        )
        .await
        .map_err(|_| STORAGE)?
        {
            return Err(DENIED);
        }
        if matches!(change, None | Some(Change::Attachments)) && !attachments.is_empty() {
            let temp = ChatMessage {
                attachments,
                ..Default::default()
            };
            let ids = mapper::profile_ids(std::slice::from_ref(&temp));
            attachments = temp.attachments;
            if !ids.is_empty() {
                let profiles = self
                    .profiles(ids.iter().map(String::as_str).collect())
                    .await?;
                for a in &mut attachments {
                    mapper::canonicalize_poll(a, &profiles)
                }
            }
        }
        let name = nullable(text(u, "name")).unwrap_or(&actor).to_owned();
        let initials = nullable(text(u, "initials"))
            .map(str::to_owned)
            .unwrap_or_else(|| mapper::message_initials(&name));
        let gender = mapper::gender(text(u, "gender")).to_owned();
        let sent = OffsetDateTime::now_utc();
        let now = iso(sent);
        let Some(change) = change else {
            let members = distinct_ids(snap.chat().member_ids.iter().map(String::as_str));
            if snap.chat().channel_type == "contact" && !snap.chat().contact_group && members.len() == 2 {
                for peer in members {
                    if peer != actor
                        && !Permissions(self.db)
                            .approved(&actor, &peer)
                            .await
                            .map_err(|_| STORAGE)?
                    {
                        return Err(DENIED);
                    }
                }
            }
            self.ensure_owners(&mut snap, &actor).await?;
            let key = if client.is_empty() {
                Uuid::new_v4().to_string()
            } else {
                name_uuid(&format!("{actor}\n{client}")).to_string()
            };
            let message = ChatMessage {
                mongo_id: message_id(&id, &key),
                chat_id: id.clone(),
                id: key,
                client_id: client.to_owned(),
                sender: name,
                sender_avatar: Some(ChatAvatarRecord {
                    id: actor.clone(),
                    initials,
                    gender,
                }),
                text: req.text,
                time: mapper::message_time(sent),
                sent_at_iso: now,
                mine: Some(false),
                reply_to: req.reply_to,
                attachments,
                ..Default::default()
            };
            return self
                .insert_message(
                    &snap.records,
                    message,
                    &actor,
                    !client.is_empty(),
                    Some(("chat.message.sent", &actor)),
                )
                .await;
        };
        let mut message = queries::message(self.db, &id, key)
            .await
            .map_err(|_| STORAGE)?
            .ok_or(StatusCode::NOT_FOUND)?;
        if matches!(change, Change::Edit | Change::Delete)
            && !message
                .sender_avatar
                .as_ref()
                .is_some_and(|a| a.id.trim() == actor)
        {
            return Err(DENIED);
        }
        if matches!(change, Change::Edit | Change::Attachments) && !message.deleted_at_iso.trim().is_empty()
        {
            return Err(BAD);
        }
        let version = message_version(&message);
        match change {
            Change::Edit if message.text == req.text => {
                return self.room_message_dto(&message, &actor, false, &snap.records).await;
            }
            Change::Edit => {
                message.previous_text.push(crate::domain::chat::TextVersion {
                    text: std::mem::take(&mut message.text),
                    edited_at_iso: std::mem::take(&mut message.edited_at_iso),
                });
                message.text = req.text;
                message.edited_at_iso = now;
            }
            Change::Delete => {
                message.text.clear();
                message.previous_text.clear();
                message.deleted_at_iso = now;
                message.deleted_by_user_id = actor.clone();
                message.deleted_by_name = name;
                message.read_by.clear();
                message.reactions.clear();
                message.attachments.clear();
                message.reply_to = None;
                message.edited_at_iso.clear();
                message.pinned_at_iso.clear();
                message.pinned_by_user_id.clear();
            }
            Change::Pin => {
                if req.pinned {
                    message.pinned_at_iso = now;
                    message.pinned_by_user_id = actor.clone();
                } else {
                    message.pinned_at_iso.clear();
                    message.pinned_by_user_id.clear();
                }
            }
            Change::Reaction => {
                message.reactions.retain(|r| r.user_id.trim() != actor);
                if !req.emoji.is_empty() {
                    message.reactions.push(ChatMessageReactionRecord {
                        user_id: actor.clone(),
                        user_name: name,
                        user_initials: initials,
                        user_gender: gender,
                        emoji: req.emoji,
                        reacted_at_iso: now,
                    });
                }
            }
            Change::Attachments => mapper::merge_votes(&mut message.attachments, attachments, &actor),
        }
        message.refresh_message_search_fields();
        self.save_change(version, &message, change == Change::Delete).await?;
        if let Some(latest) = queries::message_page(self.db, &id, "", None, 0, 1)
            .await
            .map_err(|_| STORAGE)?
            .first()
        {
            self.update_summaries(&snap.records, latest, None).await?;
        }
        self.room_message_dto(&message, &actor, true, &snap.records).await
    }

    async fn save_change(
        &self, version: Document, message: &ChatMessage, deleting: bool,
    ) -> Result<(), StatusCode> {
        let rows = self.db.collection::<ChatMessage>(ChatMessage::COLLECTION);
        let result = rows.replace_one(version, message)
            .await
            .map_err(|_| STORAGE)?;
        if result.matched_count == 0 {
            return Err(StatusCode::CONFLICT);
        }
        if deleting {
            super::chat_privacy::redact_replies(&rows, &message.chat_id, std::slice::from_ref(&message.id))
                .await
                .map_err(|_| STORAGE)?;
            self.db.collection::<Chat>(Chat::COLLECTION).update_many(
                doc! {"id":&message.chat_id,"archivedAtIso":{"$ne":null},"lastMessageId":&message.id},
                super::chat_privacy::hidden_preview(),
            ).await.map_err(|_| STORAGE)?;
        }
        Ok(())
    }

    async fn finish_reply(
        &self, chat: &str, mongo_id: &str, reply: &mut ChatMessageReplyRecord, excerpt: String,
    ) -> Result<(), StatusCode> {
        let source = queries::message(self.db, chat, &reply.id).await.map_err(|_| STORAGE)?;
        if let Some(source) = source.filter(|m| m.deleted_at_iso.trim().is_empty()) {
            reply.sender_id = source.sender_avatar.map(|a| a.id).unwrap_or_default();
            if source.subject_user_id.trim().is_empty() {
                reply.sender = source.sender;
                reply.text = excerpt;
            } else {
                reply.subject_user_id = source.subject_user_id;
                reply.sender = "System".into();
                reply.text = source.text;
            }
        } else {
            redact_reply(reply);
        }
        let filter = doc! {"_id":mongo_id,"replyTo.id":&reply.id,"replyTo.sender":"","replyTo.text":""};
        let saved = bson::to_document(&*reply).map_err(|_| STORAGE)?;
        let result = self.db.collection::<ChatMessage>(ChatMessage::COLLECTION)
            .update_one(filter, doc! {"$set":{"replyTo":saved}})
            .await.map_err(|_| STORAGE)?;
        if result.matched_count == 0 {
            redact_reply(reply);
        }
        Ok(())
    }

    // A duplicate stable message never sends a second notification or increases unread counters.
    pub async fn insert_message(
        &self,
        records: &[Chat],
        mut message: ChatMessage,
        actor: &str,
        stable: bool,
        event: Option<(&str, &str)>,
    ) -> Result<Value, StatusCode> {
        message.mongo_id = message_id(&message.chat_id, &message.id);
        message.refresh_message_search_fields();
        let rows = self.db.collection::<ChatMessage>(ChatMessage::COLLECTION);
        let quote = stage_reply(&mut message);
        let id = &message.chat_id;
        if let Err(e) = rows.insert_one(&message).await {
            if stable
                && matches!(e.kind.as_ref(),ErrorKind::Write(WriteFailure::WriteError(w)) if w.code==11000)
            {
                let previous = queries::message(self.db, id, &message.id)
                    .await
                    .map_err(|_| STORAGE)?
                    .ok_or(STORAGE)?;
                return self.room_message_dto(&previous, actor, false, records).await;
            }
            return Err(STORAGE);
        }
        if let (Some(excerpt), Some(reply)) = (quote, message.reply_to.as_mut()) {
            self.finish_reply(id, &message.mongo_id, reply, excerpt).await?;
        }
        self.update_summaries(records, &message, nullable(actor))
            .await?;
        if let Some((event, source)) = event {
            admin_telemetry::record(
                self.redis,
                self.demo,
                None,
                AdminTelemetryEvent {
                    event_key: event.into(),
                    domain: "chats".into(),
                    actor_user_id: source.into(),
                    entity_id: id.clone(),
                    ..Default::default()
                },
            )
            .await;
        }
        let result = self.room_message_dto(&message, actor, true, records).await?;
        let mut notification = result.clone();
        if !message.subject_user_id.trim().is_empty() {
            notification["text"] = mapper::notice_text(&message.text, &message.subject_user_id, None, None, &[]).into();
        }
        self.notify_recipients(records, id, &notification)
            .await
            .map_err(|_| STORAGE)?;
        Ok(result)
    }

    pub async fn message_dto(
        &self,
        m: &ChatMessage,
        actor: &str,
        publish: bool,
    ) -> Result<Value, StatusCode> {
        self.room_message_dto(m, actor, publish, &[]).await
    }

    async fn room_message_dto(
        &self, m: &ChatMessage, actor: &str, publish: bool, records: &[Chat],
    ) -> Result<Value, StatusCode> {
        if publish {
            let (dto, event) = self.message_delivery(m, actor, records).await?;
            self.publish(event).await;
            return Ok(dto);
        }
        let ids = mapper::profile_ids(std::slice::from_ref(m));
        let profiles = self.access_profiles(ids.iter().map(String::as_str)
            .chain(std::iter::once(actor)).collect()).await?;
        let members = records.iter().find(|room| room.owner_user_id == actor)
            .or_else(|| records.first()).map(|room| room.member_ids.as_slice()).unwrap_or_default();
        let dto = mapper::message_for_members(m, actor, &profiles, self.presentation.system_text, members);
        Ok(dto)
    }

    pub async fn ensure_owners(&self, snap: &mut Snapshot, actor: &str) -> Result<(), StatusCode> {
        let owned: HashSet<_> = snap
            .records
            .iter()
            .map(|r| r.owner_user_id.clone())
            .collect();
        let members = distinct_ids(
            std::iter::once(actor).chain(
                snap.records
                    .iter()
                    .flat_map(|r| r.member_ids.iter().map(String::as_str)),
            ),
        );
        for member in members.into_iter().filter(|m| !owned.contains(m)) {
            let mut copy = snap.records[0].clone();
            copy.mongo_id = owner_key(&member, &copy.chat_id);
            copy.owner_user_id = member;
            let count=self.db.collection::<ChatMessage>(ChatMessage::COLLECTION)
 .count_documents(doc!{"chatId":&copy.chat_id,"senderAvatar.id":{"$ne":&copy.owner_user_id},"readBy.id":{"$ne":&copy.owner_user_id}})
 .await.map_err(|_|STORAGE)?;
            copy.unread = Some(count.min(i32::MAX as u64) as i32);
            let fields = bson::to_document(&copy).map_err(|_| STORAGE)?;
            self.db
                .collection::<Chat>(Chat::COLLECTION)
                .update_one(doc! {"_id":&copy.mongo_id}, doc! {"$setOnInsert":fields})
                .upsert(true)
                .await
                .map_err(|_| STORAGE)?;
            snap.records.push(copy);
        }
        Ok(())
    }

    // Edits only refresh the preview. New messages also change each participant's unread counters.
    async fn update_summaries(
        &self,
        records: &[Chat],
        m: &ChatMessage,
        sender: Option<&str>,
    ) -> Result<(), StatusCode> {
        let author = m
            .sender_avatar
            .as_ref()
            .map(|a| a.id.trim())
            .unwrap_or_default();
        let subject = mapper::preview_subject(m);
        let fields =
            doc! {"lastMessageId":&m.id,"lastMessage":mapper::summary(m),"lastSenderId":author,
                "lastSubjectUserId":subject,"dateIso":&m.sent_at_iso};
        let rows = self.db.collection::<Document>(Chat::COLLECTION);
        let Some(sender) = sender else {
            rows.update_many(
                doc! {"id":&m.chat_id,"archivedAtIso":null},
                doc! {"$set":fields,"$inc":{"revision":1i64}},
            )
            .await
            .map_err(|_| STORAGE)?;
            return Ok(());
        };
        let mut recipients = Vec::new();
        for chat in records.iter().filter(|c| !c.mongo_id.is_empty()) {
            if chat.owner_user_id == sender {
                let mut copy = fields.clone();
                copy.insert("unread", 0);
                rows.update_one(
                    doc! {"_id":&chat.mongo_id,"archivedAtIso":null},
                    doc! {"$set":copy,"$inc":{"revision":1i64}},
                )
                .await
                .map_err(|_| STORAGE)?;
            } else {
                recipients.push(&chat.mongo_id);
            }
        }
        if !recipients.is_empty() {
            rows.update_many(
                doc! {"_id":{"$in":recipients},"archivedAtIso":null},
                vec![doc! {"$set":{
                    "lastMessageId":{"$literal":&m.id},
                    "lastMessage":{"$literal":mapper::summary(m)}, "lastSenderId":{"$literal":author},
                    "lastSubjectUserId":{"$literal":subject},
                    "dateIso":{"$literal":&m.sent_at_iso}, "revision":{"$add":[{"$ifNull":["$revision",0]},1i64]},
                    "unread":{"$min":[i32::MAX,{"$add":[{"$ifNull":["$unread",0]},1]}]}
                }}],
            )
            .await
            .map_err(|_| STORAGE)?;
        }
        for chat in records.iter().filter(|c| !c.mongo_id.is_empty()) {
            self.adjust_counters(
                chat,
                if chat.owner_user_id == sender {
                    -unread(chat)
                } else {
                    i32::from(unread(chat) < i32::MAX)
                },
            )
            .await?;
        }
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use super::super::test_support::{chats, update, updated};
    use crate::{common::redis::Client, mongo_test::Mongo};

    fn owner_access() -> Vec<Document> {
        use crate::mongo_test::cursor;
        vec![
            cursor("chats", vec![doc! {
                "_id":"mine", "id":"room", "ownerUserId":"v", "channelType":"contact", "unread":2,
            }]),
            cursor("accessPolicyDefinitions", vec![doc! {
                "resourceType":"chat", "permission":"message", "required":["actorMatchesSubject"],
            }]),
            cursor("accessGrants", vec![]),
        ]
    }

    #[tokio::test]
    async fn message_writes_validate_access_before_loading_content() {
        use crate::mongo_test::cursor;
        let redis = Client::new("127.0.0.1:0").unwrap();
        let actor = doc! {"userId":"v"};
        let denied = doc! {"ok":0,"code":13,"errmsg":"read"};
        let mut no_policy = owner_access();
        no_policy.truncate(1);
        no_policy.push(denied.clone());
        for (replies, subject, expected) in [
            (vec![cursor("chats", vec![])], "", DENIED),
            (vec![denied], "", STORAGE),
            (no_policy, "", STORAGE),
            (owner_access(), " other ", DENIED),
        ] {
            let count = replies.len();
            let mongo = Mongo::new(replies).await;
            let result = chats(&mongo, &actor, &redis)
                .write_message("room", "m", "delete", subject, "", MessageRequest::default()).await;
            assert_eq!(result.unwrap_err(), expected);
            assert_eq!(mongo.commands().len(), count);
        }
    }

    #[tokio::test]
    async fn direct_send_checks_permission_and_repairs_only_missing_owners() {
        use crate::{domain::administration::Stats, mongo_test::cursor, redis_test::recording};
        let actor = doc! {"userId":"v"};
        let peers = cursor("users", vec![actor.clone(), doc! {"userId":"p"}]);
        let room = doc! {
            "_id":"mine", "id":"room", "ownerUserId":"v", "channelType":"contact", "memberIds":["v","p"]
        };
        let approved = cursor("chatAccess", vec![doc! {"_id":"1:pv","status":"approved"}]);
        let count = cursor("chatMessages", vec![doc! {"n":3_i64}]);
        let fail = doc! {"ok":0,"code":13,"errmsg":"read"};
        for (tail, expected) in [
            (vec![fail.clone()], STORAGE),
            (vec![cursor("chatAccess", vec![])], DENIED),
            (vec![approved.clone(), fail.clone()], STORAGE),
            (vec![approved.clone(), count.clone(), fail], STORAGE),
            (vec![approved, count, updated(), updated(), updated(), updated(), updated(), peers.clone()], StatusCode::OK),
        ] {
            let mut replies = owner_access();
            replies[0] = cursor("chats", vec![room.clone()]);
            replies.insert(1, peers.clone());
            replies.extend(tail);
            let operations = replies.len();
            let mongo = Mongo::new(replies).await;
            let mut stream = vec!["+1-0\r\n", ":0\r\n"];
            if Stats::telemetry_settings().enabled {
                stream.extend(["+1-0\r\n", ":0\r\n"]);
            }
            let (redis, recorder) = recording(stream).await;
            let service = chats(&mongo, &actor, &redis);
            let _connected = service.sessions.register(false, "room", "p");
            let request = MessageRequest { text: "hello".into(), ..Default::default() };
            let result = service.write_message("room", "", "send", "v", "", request).await;
            let calls = mongo.commands();
            assert_eq!(calls.len(), operations);
            assert_eq!(calls[4].get_document("filter").unwrap(), &doc! {"_id":"1:pv"});
            if expected != StatusCode::OK {
                recorder.abort();
                assert_eq!(result.unwrap_err(), expected);
                assert!(!calls.iter().any(|call| call.contains_key("insert")));
                continue;
            }
            assert_eq!(result.unwrap()["text"], "hello");
            let writes = tokio::time::timeout(std::time::Duration::from_secs(3), recorder).await.unwrap().unwrap();
            let event: Value = serde_json::from_str(&writes[writes.len()-2][4]).unwrap();
            assert_eq!(event["recipientIds"], serde_json::json!({"v":true, "p":true}));
            let pipeline = calls[5].get_array("pipeline").unwrap();
            assert_eq!(pipeline[0].as_document().unwrap().get_document("$match").unwrap(), &doc! {
                "chatId":"room", "senderAvatar.id":{"$ne":"p"}, "readBy.id":{"$ne":"p"}
            });
            let repair = update(&calls[6]);
            assert_eq!(repair.get_bool("upsert"), Ok(true));
            let copy = repair.get_document("u").unwrap().get_document("$setOnInsert").unwrap();
            assert_eq!(text(copy, "_id"), owner_key("p", "room"));
            assert_eq!(text(copy, "ownerUserId"), "p");
            assert_eq!(copy.get_i32("unread"), Ok(3));
            let counter = update(&calls[10]).get_document("u").unwrap().get_document("$inc").unwrap();
            assert_eq!(counter.get_i32("activities.chat.contacts"), Ok(1));
        }
    }

    #[tokio::test]
    async fn storage_errors_stop_writes_at_the_failed_operation() {
        use crate::mongo_test::cursor;
        let actor = doc! {"userId":"v"};
        let redis = Client::new("127.0.0.1:0").unwrap();
        let failure = doc! {"ok":0,"code":13,"errmsg":"storage"};
        let row = cursor("chatMessages", vec![doc! {"chatId":"room","id":"m","text":"old","senderAvatar":{"id":"v"}}]);
        for (action, mut steps) in [
            ("edit", vec![]),
            ("edit", vec![row.clone(), updated()]),
            ("edit", vec![row.clone(), updated(), row]),
            ("send", vec![updated()]),
            ("send", vec![updated(), updated()]),
        ] {
            let mut replies = owner_access();
            replies.append(&mut steps);
            replies.push(failure.clone());
            let expected = replies.len();
            let mongo = Mongo::new(replies).await;
            let request = MessageRequest { text: "new".into(), ..Default::default() };
            let result = chats(&mongo, &actor, &redis)
                .write_message("room", "m", action, "", "", request).await;
            assert_eq!(result.unwrap_err(), STORAGE);
            assert_eq!(mongo.commands().len(), expected);
        }
        let mongo = Mongo::new(vec![failure]).await;
        let copy = Chat { mongo_id:"other".into(), owner_user_id:"p".into(), ..Default::default() };
        let result = chats(&mongo, &actor, &redis)
            .update_summaries(&[copy], &ChatMessage::default(), Some("v")).await;
        assert_eq!(result.unwrap_err(), STORAGE);
        assert!(update(&mongo.commands()[0]).get_array("u").is_ok());
    }

    #[tokio::test]
    async fn pending_requesters_can_repeat_sends_without_creating_foreign_copies() {
        use crate::{domain::administration::Stats, mongo_test::cursor, redis_test::recording};
        let actor = doc! {"userId":"v"};
        let streams = if Stats::telemetry_settings().enabled { 4 } else { 2 };
        for group in [false, true] {
            let (redis, recorder) = recording(["+1-0\r\n", ":0\r\n"].repeat(streams)).await;
            let mut replies = owner_access();
            replies[0] = cursor("chats", vec![doc! {
                "_id":"mine", "id":"room", "ownerUserId":"v", "channelType":"contact",
                "memberIds":["v"], "contactGroup":group
            }]);
            replies.extend([updated(), updated(), cursor("users", vec![actor.clone()])]);
            let mongo = Mongo::new([replies.clone(), replies].concat()).await;
            let service = chats(&mongo, &actor, &redis);
            for body in ["second", "third"] {
                let request = MessageRequest { text: body.into(), ..Default::default() };
                let result = service.write_message("room", "", "send", "", body, request).await.unwrap();
                assert_eq!(result["text"], body);
                assert_eq!(result["mine"], true);
            }
            assert_eq!(mongo.commands().len(), 12);
            let calls = tokio::time::timeout(std::time::Duration::from_secs(3), recorder).await.unwrap().unwrap();
            assert_eq!(calls.iter().filter(|cmd| cmd[0] == "XADD" && cmd[1] == "activities:chat:messages").count(), 2);
        }
    }

    #[tokio::test]
    async fn quoted_sends_stage_the_reference_and_render_the_persisted_source() {
        use crate::{mongo_test::cursor, redis_test::recording};
        let actor = doc! {"userId":"v","name":"Viewer"};
        let source = doc! {"id":"source","chatId":"room","text":"full","sender":"Viewer","senderAvatar":{"id":"v"}};
        let message = ChatMessage {
            id:"m".into(), chat_id:"room".into(), text:"joined".into(), subject_user_id:"p".into(),
            sender:"Viewer".into(), sender_avatar:Some(ChatAvatarRecord{id:"v".into(), ..Default::default()}),
            reply_to:Some(ChatMessageReplyRecord {id:"source".into(), text:"excerpt".into(), ..Default::default()}),
            ..Default::default()
        };
        let users = cursor("users", vec![actor.clone(), doc! {"userId":"p","name":"Peer"}]);
        let mongo = Mongo::new(vec![
            updated(), cursor("chatMessages", vec![source]), updated(), users.clone(), users.clone(),
        ]).await;
        let (redis, recorder) = recording(vec!["+1-0\r\n", ":0\r\n"]).await;
        let service = chats(&mongo, &actor, &redis);
        let sent = service.insert_message(&[], message.clone(), "v", false, None).await.unwrap();
        assert_eq!(sent["replyTo"]["text"], "excerpt");
        assert_eq!(sent["replyTo"]["sender"], "Viewer");
        let preview = service.message_dto(&message, "v", false).await.unwrap();
        assert_eq!(sent["id"], preview["id"]);
        let writes = tokio::time::timeout(std::time::Duration::from_secs(3), recorder).await.unwrap().unwrap();
        assert_eq!(writes.len(), 2);
        let calls = mongo.commands();
        let pending = calls[0].get_array("documents").unwrap()[0].as_document().unwrap()
            .get_document("replyTo").unwrap();
        assert_eq!(text(pending, "id"), "source");
        assert!(text(pending, "text").is_empty());
        let reply = update(&calls[2]).get_document("u").unwrap().get_document("$set").unwrap()
            .get_document("replyTo").unwrap();
        assert_eq!(text(reply, "senderId"), "v");

        let failure = doc! {"ok":0,"code":13,"errmsg":"notification"};
        let mongo = Mongo::new(vec![updated(), users, failure]).await;
        let room = Chat { owner_user_id:"p".into(), ..Default::default() };
        let (redis, recorder) = recording(vec!["+1-0\r\n", ":0\r\n"]).await;
        let mut ordinary = message;
        ordinary.subject_user_id.clear();
        ordinary.reply_to = None;
        let result = chats(&mongo, &actor, &redis)
            .insert_message(&[room], ordinary, "v", false, None).await;
        assert_eq!(result.unwrap_err(), STORAGE);
        assert_eq!(mongo.commands().len(), 3);
        let writes = tokio::time::timeout(std::time::Duration::from_secs(3), recorder).await.unwrap().unwrap();
        assert_eq!(writes.len(), 2);
    }

    #[tokio::test]
    async fn only_new_messages_change_unread_and_edits_rebuild_search_fields() {
        use crate::{domain::administration::Stats, mongo_test::cursor, redis_test::recording};
        use serde_json::json;
        let actor = doc! {"userId":"v","name":"Viewer Alex","gender":"Female"};
        let mut stored = Document::new();
        for (action, data) in [
            ("send", json!({"attachments":[{"type":" IMAGE ","entityId":" file ","title":" Photo "}]})),
            ("edit", json!({"text":" first "})),
            ("edit", json!({"text":"second"})),
            ("pin", json!({"pinned":true})),
            ("pin", json!({"pinned":false})),
            ("reaction", json!({"emoji":" yes "})),
            ("reaction", json!({"emoji":""})),
            ("attachments", json!({"attachments":[{"type":"event","entityId":"e","ownerUserId":"v","url":" event "}]})),
            ("delete", json!({})),
        ] {
            if action == "edit" && data["text"] == "second" {
                stored.insert("text", " old ");
            }
            let mut replies = owner_access();
            let mut stream = Vec::new();
            if action == "send" {
                replies.extend([doc! {"ok":1,"n":1}, updated(), updated()]);
                if Stats::telemetry_settings().enabled {
                    stream.extend(["+1-0\r\n", ":0\r\n"]);
                }
                stream.push("-ERR offline\r\n");
            } else {
                if action == "attachments" {
                    replies.push(cursor("users", vec![actor.clone()]));
                }
                replies.extend([cursor("chatMessages", vec![stored.clone()]), updated()]);
                if action == "delete" {
                    replies.extend([updated(), updated(), cursor("chatMessages", vec![])]);
                } else {
                    let latest = doc! {"id":"latest","chatId":"room","text":"Newest"};
                    replies.extend([cursor("chatMessages", vec![latest]), updated()]);
                }
                stream.extend(["+1-0\r\n", ":0\r\n"]);
            }
            replies.push(cursor("users", vec![actor.clone()]));
            let expected = replies.len();
            let mongo = Mongo::new(replies).await;
            let (redis, recorder) = recording(stream).await;
            let request = serde_json::from_value(data.clone()).unwrap();
            let item = chats(&mongo, &actor, &redis)
                .write_message(" room ", text(&stored,"id"), action, "v", "", request).await.unwrap_or_else(|e| panic!("{action}: {e}"));
            let calls = mongo.commands();
            assert_eq!(calls.len(), expected, "{action}");
            let writes = tokio::time::timeout(std::time::Duration::from_secs(3), recorder).await.unwrap().unwrap();
            let event = writes.iter().find(|args| args[0] == "XADD" && args[1] == "activities:chat:messages").unwrap();
            let event: Value = serde_json::from_str(&event[4]).unwrap();
            assert_eq!(event["id"], item["id"]);
            assert!(event.get("messageAttachmentKeys").is_none());
            if action == "send" {
                stored = calls[3].get_array("documents").unwrap()[0].as_document().unwrap().clone();
                let sent = crate::common::parse_instant(text(&stored, "sentAtIso")).unwrap();
                assert_eq!(text(&stored, "time"), mapper::message_time(sent));
                assert_eq!(item["senderInitials"], "VA");
                assert_eq!(item["senderGender"], "woman");
                let summary = update(&calls[4]).get_document("u").unwrap().get_document("$set").unwrap();
                assert_eq!(summary.get_i32("unread"), Ok(0));
                let inc = update(&calls[5]).get_document("u").unwrap().get_document("$inc").unwrap();
                assert_eq!(inc.get_i32("activities.chat.contacts"), Ok(-2));
            } else {
                assert!(!calls.iter().any(|c| text(c,"update") == "users"));
                let change = calls.iter().find(|c| text(c,"update") == "chatMessages").unwrap();
                stored = update(change).get_document("u").unwrap().clone();
                if action != "delete" {
                    let preview = update(&calls[expected - 2]).get_document("u").unwrap();
                    assert_eq!(preview.get_document("$inc").unwrap(), &doc! {"revision":1i64});
                    let set = preview.get_document("$set").unwrap();
                    assert_eq!(text(set,"lastMessageId"), "latest");
                    assert!(!set.contains_key("unread"));
                }
            }
            let message: ChatMessage = bson::from_document(stored.clone()).unwrap();
            match action {
                "send" => assert_eq!(message.message_attachment_keys, ["image:file"]),
                "edit" => {
                    assert_eq!(message.text, data["text"].as_str().unwrap().trim());
                    let previous = if message.text == "first" { "" } else { " old " };
                    assert_eq!(message.previous_text.last().unwrap().text, previous);
                }
                "pin" => {
                    let pinned = data["pinned"] == true;
                    assert_eq!(!message.pinned_at_iso.is_empty(), pinned);
                    assert_eq!(message.pinned_by_user_id, if pinned { "v" } else { "" });
                }
                "reaction" if data["emoji"] == "" => assert!(message.message_reaction_user_ids.is_empty()),
                "reaction" => {
                    assert_eq!(message.message_reaction_user_ids, ["v"]);
                    assert_eq!(message.reactions[0].emoji, "yes");
                    assert_eq!(message.reactions[0].user_initials, "VA");
                }
                "attachments" => assert_eq!(message.message_attachment_keys, ["event:e"]),
                "delete" => {
                    assert!(message.previous_text.is_empty());
                    assert!(message.message_attachment_keys.is_empty());
                    assert!(message.text.is_empty());
                    assert_eq!(message.deleted_by_user_id, "v");
                }
                _ => unreachable!(),
            }
        }
    }

    #[tokio::test]
    async fn only_stable_sends_can_return_the_previous_message() {
        use crate::mongo_test::cursor;
        let redis = Client::new("127.0.0.1:0").unwrap();
        let owner = doc! {"userId":"v"};
        let stable = name_uuid("v\nclient").to_string();
        let previous = doc! {"id":&stable,"text":"original","senderAvatar":{"id":"v"}};
        for (client, code, tail, success) in [
            (" client ", 11000, vec![cursor("chatMessages",vec![previous]),cursor("users",vec![owner.clone()])], true),
            ("client", 11000, vec![cursor("chatMessages",vec![])], false),
            ("client", 11000, vec![doc! {"ok":0,"code":13,"errmsg":"read"}], false),
            (" ", 11000, vec![], false),
            ("client", 121, vec![], false),
        ] {
            let mut replies = vec![
                cursor("chats",vec![doc! {"ownerUserId":"v","id":"room"}]),
                cursor("accessPolicyDefinitions",vec![doc! {"resourceType":"chat","permission":"message"}]),
                cursor("accessGrants",vec![]),
                doc! {"ok":1,"n":0,"writeErrors":[{"index":0,"code":code,"errmsg":"write"}]},
            ];
            replies.extend(tail);
            let expected = replies.len();
            let mongo = Mongo::new(replies).await;
            let request = MessageRequest { text: "retry".into(), ..Default::default() };
            let result = chats(&mongo,&owner,&redis).write_message("room","","send","",client,request).await;
            if success {
                let item = result.unwrap();
                assert_eq!(item["id"], stable);
                assert_eq!(item["text"], "original");
                assert_eq!(item["mine"], true);
            } else {
                assert_eq!(result.unwrap_err(), STORAGE);
            }
            let calls = mongo.commands();
            assert_eq!(calls.len(),expected);
            let inserted = calls[3].get_array("documents").unwrap()[0].as_document().unwrap();
            assert_eq!(text(inserted,"id") == stable, !client.trim().is_empty());
            assert_eq!(text(inserted,"clientId"),client.trim());
            if calls.len() > 4 {
                assert_eq!(calls[4].get_document("filter").unwrap(), &doc! {"chatId":"room","id":&stable});
            }
        }
    }

    #[tokio::test]
    async fn unchanged_edits_require_ownership_and_do_not_republish() {
        use crate::mongo_test::cursor;
        let redis = Client::new("127.0.0.1:0").unwrap();
        let profile = doc! {"userId":"v","name":"Viewer"};
        let policy = doc! {"permission":"chat.message.edit","resourceType":"chat","required":["actorMatchesSubject"]};
        let room = doc! {"id":"room","ownerUserId":"v"};
        let edited = "2026-02-01T11:00:00Z";
        let message = doc! {"id":"m","chatId":"room","senderAvatar":{"id":"v"},"text":"hello","editedAtIso":edited};
        let mut deleted = message.clone();
        deleted.insert("deletedAtIso", "now");
        let mut other = message.clone();
        other.insert("senderAvatar", doc! {"id":"other"});
        let request = || MessageRequest { text: " hello ".into(), ..Default::default() };
        for (row, expected) in [(None, StatusCode::NOT_FOUND), (Some(other), DENIED), (Some(deleted), BAD), (Some(message), StatusCode::OK)] {
            let mut replies = vec![
                cursor("chats",vec![room.clone()]), cursor("accessPolicyDefinitions",vec![policy.clone()]),
                cursor("accessGrants", vec![]), cursor("chatMessages", row.into_iter().collect()),
            ];
            if expected == StatusCode::OK {
                replies.push(cursor("users", vec![profile.clone()]));
            }
            let mongo = Mongo::new(replies).await;
            let service = chats(&mongo, &profile, &redis);
            let result = service.write_message(" room ", " m ", "edit", " v ", "", request()).await;
            if expected == StatusCode::OK {
                let item = result.unwrap();
                assert_eq!(item["text"], "hello");
                assert_eq!(item["editedAtIso"], edited);
            } else {
                assert_eq!(result.unwrap_err(), expected);
            }
            let calls = mongo.commands();
            assert_eq!(calls[3].get_document("filter").unwrap(), &doc! {"chatId":"room","id":"m"});
            assert!(!calls.iter().any(|c| c.contains_key("update")));
        }
        let mongo = Mongo::new(vec![]).await;
        let service = chats(&mongo, &profile, &redis);
        for (action, key, expected) in [("unknown", "m", StatusCode::NOT_FOUND), ("edit"," ",BAD), ("edit","m",BAD), ("send","",BAD)] {
            let result = service.write_message("room", key, action, "", "", MessageRequest::default()).await;
            assert_eq!(result.unwrap_err(), expected);
        }
        assert!(mongo.commands().is_empty());
    }

    #[tokio::test]
    async fn changes_require_the_original_room_version_and_quote() {
        use super::super::test_support::unchanged;

        let mut message = ChatMessage {
            mongo_id: "key".into(), chat_id: "room".into(), id: "original".into(), ..Default::default()
        };
        assert_eq!(message_version(&message), doc! {
            "_id":"key","chatId":"room","editedAtIso":{"$in":[null,""]},"deletedAtIso":{"$in":[null,""]}
        });
        message.edited_at_iso = "then".into();
        message.deleted_at_iso = "now".into();
        message.reply_to = Some(ChatMessageReplyRecord { text: " quote ".into(), ..Default::default() });
        let version = message_version(&message);
        message.reply_to = None;
        message.edited_at_iso.clear();
        message.deleted_at_iso = "later".into();

        let owner = doc! {"userId":"a"};
        let redis = Client::new("127.0.0.1:0").unwrap();
        let failure = doc! {"ok":0, "code":13, "errmsg":"write"};
        for (script, deleting, expected) in [
            (vec![updated()], false, Ok(())),
            (vec![unchanged()], true, Err(StatusCode::CONFLICT)),
            (vec![failure.clone()], true, Err(STORAGE)),
            (vec![updated(), failure.clone()], true, Err(STORAGE)),
            (vec![updated(), updated(), failure], true, Err(STORAGE)),
            (vec![updated(), updated(), updated()], true, Ok(())),
        ] {
            let count = script.len();
            let mongo = Mongo::new(script).await;
            let service = chats(&mongo, &owner, &redis);
            assert_eq!(service.save_change(version.clone(), &message, deleting).await, expected);
            let calls = mongo.commands();
            assert_eq!(calls.len(), count);
            if count == 3 {
                assert_eq!(calls[2].get_str("update").unwrap(), "chats");
                let preview = update(&calls[2]);
                assert_eq!(preview.get_document("q").unwrap(), &doc! {
                    "id":"room","archivedAtIso":{"$ne":null},"lastMessageId":"original"
                });
                assert_eq!(preview.get_document("u").unwrap(), &doc! {
                    "$set":{"lastMessage":"Message unavailable","lastSenderId":""},"$unset":{"lastSubjectUserId":""}
                });
            }
            if count >= 2 {
                let redacted = update(&calls[1]);
                assert_eq!(redacted.get_document("q").unwrap(), &doc! {"chatId":"room","replyTo.id":{"$in":["original"]}});
                assert_eq!(redacted.get_document("u").unwrap(), &doc! {
                    "$set":{"replyTo.sender":"Deleted user","replyTo.text":"Message unavailable"},
                    "$unset":{"replyTo.senderId":"","replyTo.subjectUserId":""}
                });
            }
            assert_eq!(update(&calls[0]).get_document("q").unwrap(), &doc! {
                "_id":"key", "chatId":"room", "editedAtIso":"then", "deletedAtIso":"now", "replyTo.text":" quote "
            });
            assert_eq!(text(update(&calls[0]).get_document("u").unwrap(), "deletedAtIso"), "later");
        }
    }

    #[tokio::test]
    async fn pending_replies_use_only_the_source_in_the_same_chat() {
        use super::super::test_support::unchanged;
        use crate::mongo_test::cursor;
        let redis = Client::new("127.0.0.1:0").unwrap();
        let owner = doc! {"userId":"a"};
        let mut message = ChatMessage::default();
        assert_eq!(stage_reply(&mut message), None);
        message.reply_to = Some(ChatMessageReplyRecord { id: " ".into(), ..Default::default() });
        assert_eq!(stage_reply(&mut message), None);
        assert!(message.reply_to.is_none());

        let regular = doc! {"sender":"Alex","senderAvatar":{"id":"a"},"text":"full"};
        let notice = doc! {"subjectUserId":"b","text":"joined."};
        for (source, result, sender, body, author, subject) in [
            (vec![regular], updated(), "Alex", "excerpt", "a", ""),
            (vec![notice.clone()], updated(), "System", "joined.", "", "b"),
            (vec![], updated(), "Deleted user", "Message unavailable", "", ""),
            (vec![doc! {"deletedAtIso":"now"}], updated(), "Deleted user", "Message unavailable", "", ""),
            (vec![notice], unchanged(), "Deleted user", "Message unavailable", "", ""),
        ] {
            let mongo = Mongo::new(vec![cursor("chatMessages",source), result]).await;
            let service = chats(&mongo, &owner, &redis);
            message.reply_to = Some(ChatMessageReplyRecord {
                id: " original ".into(), sender: "untrusted".into(), sender_id: "untrusted".into(),
                subject_user_id: "untrusted".into(), text: "excerpt".into(),
            });
            let excerpt = stage_reply(&mut message).unwrap();
            let reply = message.reply_to.as_mut().unwrap();
            assert_eq!(bson::to_document(&*reply).unwrap(), doc! {"id":"original","sender":"","text":""});
            service.finish_reply("room", "key", reply, excerpt).await.unwrap();
            assert_eq!(reply.sender, sender);
            assert_eq!(reply.text, body);
            assert_eq!(reply.sender_id, author);
            assert_eq!(reply.subject_user_id, subject);
            let calls = mongo.commands();
            assert_eq!(calls[0].get_document("filter").unwrap(), &doc! {"chatId":"room","id":"original"});
            assert_eq!(update(&calls[1]).get_document("q").unwrap(),
                &doc! {"_id":"key","replyTo.id":"original","replyTo.sender":"","replyTo.text":""});
        }
        let failure = doc! {"ok":0,"code":2,"errmsg":"storage"};
        for script in [vec![failure.clone()], vec![cursor("chatMessages",vec![]), failure]] {
            let mongo = Mongo::new(script).await;
            let service = chats(&mongo, &owner, &redis);
            let mut reply = ChatMessageReplyRecord { id: "original".into(), ..Default::default() };
            assert_eq!(service.finish_reply("room", "key", &mut reply, "excerpt".into()).await, Err(STORAGE));
        }
    }

    #[tokio::test]
    async fn unread_limit_updates_the_preview_without_crediting_the_account() {
        let mongo = Mongo::new(vec![updated()]).await;
        let actor = doc! {"userId":"v"};
        let redis = Client::new("127.0.0.1:0").unwrap();
        let room = Chat {
            mongo_id:"peer".into(), owner_user_id:"p".into(), unread:Some(i32::MAX), ..Default::default()
        };
        let message = ChatMessage { id:"next".into(), ..Default::default() };
        chats(&mongo, &actor, &redis).update_summaries(&[room], &message, Some("v")).await.unwrap();
        let calls = mongo.commands();
        assert_eq!(calls.len(), 1);
        let stage = update(&calls[0]).get_array("u").unwrap()[0].as_document().unwrap();
        let set = stage.get_document("$set").unwrap();
        assert_eq!(set.get_document("lastMessageId").unwrap(), &doc! {"$literal":"next"});
        let min = set.get_document("unread").unwrap().get_array("$min").unwrap();
        assert_eq!(min[0].as_i32(), Some(i32::MAX));
    }

    #[tokio::test]
    async fn preview_keeps_notice_subject_and_clears_it_for_all_copies_on_send() {
        let mongo = Mongo::new(vec![updated(), updated(), updated(), updated(), updated()]).await;
        let owner = doc! {"userId":"a"};
        let redis = Client::new("127.0.0.1:0").unwrap();
        let service = chats(&mongo, &owner, &redis);
        let mut message = ChatMessage {
            id: "m".into(), chat_id: "room".into(), text: "joined".into(), subject_user_id: "b".into(),
            ..Default::default()
        };
        service.update_summaries(&[], &message, None).await.unwrap();
        message.deleted_at_iso = "now".into();
        service.update_summaries(&[], &message, None).await.unwrap();
        message.deleted_at_iso.clear();
        message.id = "$next".into();
        message.text = "hello".into();
        message.subject_user_id.clear();
        let copies = ["a", "b"].map(|id| Chat {
            owner_user_id: id.into(), mongo_id: id.into(), ..Default::default()
        });
        service.update_summaries(&copies, &message, Some("a")).await.unwrap();
        let calls = mongo.commands();
        let fields = |i: usize| update(&calls[i]).get_document("u").unwrap().get_document("$set").unwrap();
        assert_eq!(text(fields(0), "lastSubjectUserId"), "b");
        assert_eq!(text(fields(0), "lastMessageId"), "m");
        assert_eq!(text(fields(1), "lastMessage"), "Deleted a message");
        assert_eq!(fields(1)["lastSubjectUserId"], bson::Bson::Null);
        assert_eq!(text(fields(2), "lastMessageId"), "$next");
        assert_eq!(text(fields(2), "lastMessage"), "hello");
        assert_eq!(fields(2)["lastSubjectUserId"], bson::Bson::Null);
        let pipeline = update(&calls[3]).get_array("u").unwrap();
        let other = pipeline[0].as_document().unwrap().get_document("$set").unwrap();
        assert_eq!(text(other.get_document("lastMessageId").unwrap(), "$literal"), "$next");
        assert_eq!(other.get_document("lastSubjectUserId").unwrap()["$literal"], bson::Bson::Null);
    }
}
