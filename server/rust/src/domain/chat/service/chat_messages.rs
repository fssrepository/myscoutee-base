use super::{
    chat::{Chats, Snapshot},
    chat_page::Cursor,
};
use crate::{
    common::{iso, parse_instant},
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

fn archived_text(message: &mut ChatMessage, cutoff: OffsetDateTime) {
    if !message.deleted_at_iso.is_empty()
        || message.edited_at_iso.is_empty()
        || parse_instant(&message.edited_at_iso).is_some_and(|at| at <= cutoff)
    {
        return;
    }
    let previous = message.previous_text.iter().rev().find(|v| {
        let time = nullable(&v.edited_at_iso).unwrap_or(&message.sent_at_iso);
        parse_instant(time).is_some_and(|at| at <= cutoff)
    });
    if let Some(v) = previous {
        message.text.clone_from(&v.text);
        message.edited_at_iso.clone_from(&v.edited_at_iso);
    } else {
        message.text = "Message unavailable".into();
        message.edited_at_iso.clear();
    }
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
        let snapshot = self.resolve_room(id, true).await?;
        let cutoff = &snapshot.chat().archived_at_iso;
        let viewer = text(&snapshot.actor, "userId");
        let id = &snapshot.chat().chat_id;
        let limit = limit.clamp(1, 100) as u64;
        let cursor = cursor.trim();
        let target = target.trim();
        let mut anchor = Cursor::read(cursor).filter(|c| !c.at.is_empty());
        let start = cursor.parse::<i32>().unwrap_or_default().max(0) as u64;
        if !target.is_empty() {
            let m = queries::message(self.db, id, target)
                .await
                .map_err(|_| STORAGE)?
                .ok_or(StatusCode::NOT_FOUND)?;
            if !cutoff.is_empty() && (m.sent_at_iso.is_empty() || &m.sent_at_iso > cutoff) {
                return Err(StatusCode::NOT_FOUND);
            }
            if cursor.is_empty() {
                anchor =
                    queries::target_boundary(self.db, id, cutoff, &m.sent_at_iso, &m.id, limit)
                        .await
                        .map_err(|_| STORAGE)?
                        .map(|r| Cursor {
                            id: r.id,
                            at: r.sent_at_iso,
                            unread: None,
                        });
            }
        }
        let total = queries::message_count(self.db, id, cutoff)
            .await
            .map_err(|_| STORAGE)?;
        let mut read = Value::Null;
        let mut items = Vec::new();
        let mut next = None;
        if start < total {
            let before = anchor.as_ref().map(|c| (c.at.as_str(), c.id.as_str()));
            let size = limit as i64 + i64::from(before.is_some());
            let mut messages = queries::message_page(self.db, id, cutoff, before, start, size)
                .await
                .map_err(|_| STORAGE)?;
            let more = messages.len() > limit as usize
                || (before.is_none() && start + (messages.len() as u64) < total);
            messages.truncate(limit as usize);
            if more && let Some(last) = messages.last() {
                next = Some(
                    Cursor {
                        id: last.id.clone(),
                        at: last.sent_at_iso.clone(),
                        unread: None,
                    }
                    .encode(),
                );
            }
            if let Some(at) = parse_instant(cutoff) {
                for message in &mut messages {
                    archived_text(message, at);
                }
            } else if mark_viewed {
                read = self
                    .mark_read(
                        &snapshot,
                        &mut messages,
                        target,
                        start == 0 && target.is_empty() && before.is_none(),
                    )
                    .await?;
            }
            let ids = mapper::profile_ids(&messages);
            let mut profiles = self
                .access_profiles(ids.iter().map(String::as_str).collect())
                .await?;
            profiles.insert(viewer.to_owned(), snapshot.actor.clone());
            items = messages
                .iter()
                .map(|m| mapper::message_for_members(m, viewer, &profiles, self.presentation.system_text, &snapshot.chat().member_ids))
                .collect();
        }
        let recipient = nullable(text(&snapshot.actor, "accountUserId")).unwrap_or(viewer);
        let unread = self.inbox(recipient).unread().await?;
        Ok(
            json!({"items":items,"total":total,"nextCursor":next,"read":read,"notificationUnread":unread}),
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
        let old = self.db.collection::<Chat>(Chat::COLLECTION).find_one_and_update(
            doc! {"id":&chat.chat_id,"ownerUserId":viewer,"archivedAtIso":null,"unread":{"$gt":0}},
            vec![doc! {"$set":{"unread":remaining,"revision":{"$add":[{"$max":[1i64,"$revision"]},1i64]}}}],
        ).await.map_err(|_| STORAGE)?;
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
                || m.message_read_by_user_ids.iter().any(|id| id.trim() == viewer)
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
            self.publish_activity(&snapshot.records, json!({"type":"read","chatId":id,"senderId":viewer,"senderInitials":avatar["initials"],"senderGender":avatar["gender"],"senderImageUrl":avatar["imageUrl"],"messageIds":ids,"readAtIso":now,"unread":unread})).await;
        }
        Ok(
            json!({"userId":viewer,"userInitials":avatar["initials"],"userGender":avatar["gender"],"userImageUrl":avatar["imageUrl"],"messageIds":ids,"readAtIso":now,"unread":unread}),
        )
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use super::super::test_support::{chats, unchanged, update, updated};
    use crate::{common::redis::Client, mongo_test::{Mongo, cursor}};

    fn room(unread: i32) -> Snapshot {
        Snapshot {
            actor: doc! {"userId":"v","accountUserId":"parent","name":"Viewer Alex","gender":"Female","images":[" photo "]},
            records: vec![Chat {
                owner_user_id: "v".into(), chat_id: "room".into(), channel_type: "contact".into(),
                unread: Some(unread), ..Default::default()
            }],
            viewer: 0,
        }
    }

    #[tokio::test]
    async fn partial_reads_only_publish_confirmed_ids_and_use_the_stored_count() {
        let snapshot = room(10);
        let mut rows = [
            doc! {}, doc! {"id":"mine","senderAvatar":{"id":" v "}}, doc! {"id":"deleted","deletedAtIso":"now"},
            doc! {"id":"seen","readBy":[{"id":"v"}]}, doc! {"id":"indexed","messageReadByUserIds":["v"]},
            doc! {"id":"race"}, doc! {"id":"first"}, doc! {"id":"second"},
        ].map(|row| bson::from_document::<ChatMessage>(row).unwrap());
        let (redis, recorder) = crate::redis_test::recording(vec!["+1-0\r\n",":0\r\n"]).await;
        let mongo = Mongo::new(vec![
            unchanged(), updated(), updated(),
            doc! {"ok":1,"value":{"ownerUserId":"v","unread":3,"channelType":"supportCase"}},
            updated(), updated(), updated(),
        ]).await;
        let service = chats(&mongo, &snapshot.actor, &redis);
        let result = service.mark_read(&snapshot, &mut rows, "", false).await.unwrap();
        assert_eq!(result["messageIds"], json!(["first","second"]));
        assert_eq!(result["unread"], 1);
        assert!(rows[5].read_by.is_empty());
        assert_eq!(rows[6].read_by[0].id, "v");
        assert_eq!(rows[7].message_read_by_user_ids, ["v"]);
        let calls = mongo.commands();
        for (command, key) in calls.iter().zip(["race", "first", "second"]) {
            let filter = update(command).get_document("q").unwrap();
            assert_eq!(filter.get_str("id").unwrap(), key);
            assert_eq!(filter.get_document("messageReadByUserIds").unwrap(), &doc! {"$ne":"v"});
        }
        let query = calls[3].get_document("query").unwrap();
        assert!(query.is_null("archivedAtIso"));
        assert_eq!(query.get_str("ownerUserId").unwrap(), "v");
        let delta = update(&calls[4]).get_document("u").unwrap().get_document("$inc").unwrap();
        assert_eq!(delta.get_i32("activities.chat.appSupport").unwrap(), -2);
        let alerts = update(&calls[5]).get_document("q").unwrap();
        assert_eq!(alerts.get_str("recipientUserId").unwrap(), "parent");
        assert_eq!(alerts.get_document("payload.messageId").unwrap(), &doc! {"$in":["first","second"]});
        let parent = update(&calls[6]);
        assert_eq!(parent.get_document("q").unwrap(), &doc! {"userId":"parent"});
        assert_eq!(parent.get_document("u").unwrap(), &doc! {"$inc":{"activities.notifications":-1}});
        let writes = tokio::time::timeout(std::time::Duration::from_secs(3), recorder).await.unwrap().unwrap();
        let event: Value = serde_json::from_str(&writes[0][4]).unwrap();
        assert_eq!(event["messageIds"], result["messageIds"]);
        assert_eq!(event["unread"], 1);
    }

    #[tokio::test]
    async fn whole_reads_clear_remaining_unread_without_fabricating_receipts() {
        let redis = Client::new("127.0.0.1:0").unwrap();
        let snapshot = room(4);
        let mongo = Mongo::new(vec![
            unchanged(), unchanged(),
            doc! {"ok":1,"value":{"ownerUserId":"v","unread":2,"channelType":"contact"}}, updated(),
        ]).await;
        let service = chats(&mongo, &snapshot.actor, &redis);
        assert_eq!(service.reduce_unread(snapshot.chat(), "other", 2, false).await.unwrap(), 0);
        assert_eq!(service.reduce_unread(snapshot.chat(), "v", 0, false).await.unwrap(), 4);
        let result = service.mark_read(&snapshot, &mut [], "", true).await.unwrap();
        assert_eq!(result["unread"], 0);
        assert_eq!(result["messageIds"], json!([]));
        let calls = mongo.commands();
        assert!(!update(&calls[0]).get_document("q").unwrap().contains_key("payload.messageId"));
        assert!(update(&calls[1]).get_bool("multi").unwrap());
        let delta = update(&calls[3]).get_document("u").unwrap().get_document("$inc").unwrap();
        assert_eq!(delta.get_i32("activities.chat.contacts").unwrap(), -2);
    }

    #[tokio::test]
    async fn already_read_missing_and_failed_updates_do_not_emit_receipts() {
        let redis = Client::new("127.0.0.1:0").unwrap();
        let snapshot = room(0);
        let mongo = Mongo::new(vec![
            unchanged(), unchanged(), unchanged(), unchanged(), doc! {"ok":1,"value":null},
            doc! {"ok":0,"code":13,"errmsg":"read"},
        ]).await;
        let service = chats(&mongo, &snapshot.actor, &redis);
        let mut rows = [ChatMessage { id: "m".into(), ..Default::default() }];
        assert!(service.mark_read(&snapshot, &mut [], "", true).await.unwrap().is_null());
        assert!(service.mark_read(&snapshot, &mut rows, "", true).await.unwrap().is_null());
        assert!(service.mark_read(&snapshot, &mut rows, "other", false).await.unwrap().is_null());
        assert!(service.mark_read(&snapshot, &mut rows, "m", false).await.unwrap().is_null());
        assert_eq!(service.reduce_unread(snapshot.chat(), "v", 1, false).await.unwrap(), 0);
        assert_eq!(service.mark_read(&snapshot, &mut rows, "m", false).await.unwrap_err(), STORAGE);
        assert_eq!(mongo.commands().len(), 6);
    }

    #[tokio::test]
    async fn target_seeks_by_time_and_id_before_continuing_without_marking_read() {
        let redis = Client::new("127.0.0.1:0").unwrap();
        let owner = doc! {"userId":"v"};
        let at = "2026-01-03T08:00:00Z";
        let item = |id: &str| doc! {"id":id,"sentAtIso":at,"senderAvatar":{"id":"peer"}};
        let active = cursor("chats", vec![doc! {"id":"room","ownerUserId":"v"}]);
        let target = cursor("chatMessages", vec![item("m")]);
        let profiles = cursor("users", vec![doc! {"userId":"peer"}]);
        let inbox = cursor("userNotifications", vec![doc! {"n":2}]);
        let count = |n: i32| cursor("chatMessages", vec![doc! {"n":n}]);
        let replies = vec![
            active.clone(), target.clone(), count(14001), cursor("chatMessages", vec![item("z")]),
            count(14005), cursor("chatMessages", vec![item("m"),item("b"),item("a")]), profiles.clone(), inbox.clone(),
        ];
        for i in 1..replies.len() {
            let mut failed = replies[..i].to_vec();
            failed.push(doc! {"ok":0,"code":13,"errmsg":"offline"});
            let mongo = Mongo::new(failed).await;
            let result = chats(&mongo, &owner, &redis).messages("room", "", "m", 2, false).await;
            assert_eq!(result.unwrap_err(), STORAGE);
            assert_eq!(mongo.commands().len(), i + 1);
        }
        let mongo = Mongo::new(replies).await;
        let page = chats(&mongo, &owner, &redis).messages(" room ", "  ", " m ", 2, false).await.unwrap();
        assert_eq!(page["total"], 14005);
        assert_eq!(page["notificationUnread"], 2);
        assert_eq!(page["items"].as_array().unwrap().len(), 2);
        let next = page["nextCursor"].as_str().unwrap();
        assert_eq!(serde_json::from_str::<Value>(next).unwrap(), json!({"id":"b","at":at}));
        let calls = mongo.commands();
        assert_eq!(calls[1].get_document("filter").unwrap(), &doc! {"chatId":"room","id":"m"});
        assert_eq!(calls[3].get_i64("skip").unwrap(), 1);
        assert_eq!(calls[3].get_document("projection").unwrap(), &doc! {"_id":0,"sentAtIso":1,"id":1});
        assert_eq!(calls[3].get_document("sort").unwrap(), &doc! {"sentAtIso":1,"id":1});
        let before = |command: &Document| command.get_document("filter").unwrap().get_array("$or").unwrap()[1].clone();
        assert_eq!(before(&calls[5]), Bson::Document(doc! {"sentAtIso":at,"id":{"$lt":"z"}}));
        assert_eq!(calls[6].get_document("filter").unwrap(), &doc! {"userId":{"$in":["peer"]}});
        let mongo = Mongo::new(vec![
            active, target, count(14006), cursor("chatMessages",vec![item("a")]), profiles, inbox,
        ]).await;
        let page = chats(&mongo, &owner, &redis).messages("room", next, "m", 2, true).await.unwrap();
        assert!(page["read"].is_null() && page["nextCursor"].is_null());
        assert_eq!(before(&mongo.commands()[3]), Bson::Document(doc! {"sentAtIso":at,"id":{"$lt":"b"}}));
    }

    #[tokio::test]
    async fn missing_archived_and_empty_target_pages_never_publish() {
        let redis = Client::new("127.0.0.1:0").unwrap();
        let owner = doc! {"userId":"v"};
        let active = cursor("chats", vec![doc! {"id":"room","ownerUserId":"v"}]);
        let archived = cursor("chats", vec![doc! {"id":"room","ownerUserId":"v","archivedAtIso":"2026-01-02T00:00:00Z"}]);
        let item = |at: &str| cursor("chatMessages", vec![doc! {"id":"m","sentAtIso":at}]);
        let count = cursor("chatMessages", vec![doc! {"n":1}]);
        let empty = cursor("chatMessages", vec![]);
        let inbox = cursor("userNotifications", vec![doc! {"n":3}]);
        for replies in [
            vec![active.clone(), empty.clone()],
            vec![cursor("chats", vec![]), archived.clone(), item("")],
            vec![cursor("chats", vec![]), archived.clone(), item("2026-01-03T00:00:00Z")],
        ] {
            let mongo = Mongo::new(replies).await;
            let page = chats(&mongo, &owner, &redis).messages("room", "", "m", 1, true).await;
            assert_eq!(page.unwrap_err(), StatusCode::NOT_FOUND);
            mongo.commands();
        }
        for (offset, id, replies) in [
            ("1", "m", vec![active.clone(), item("then"), count.clone(), inbox.clone()]),
            ("-1", "", vec![active.clone(), count.clone(), empty.clone(), inbox.clone()]),
            ("", "m", vec![cursor("chats", vec![]), archived, item("2026-01-01T00:00:00Z"),
                count.clone(), count.clone(), empty.clone(), inbox.clone()]),
            ("", "", vec![active, count, empty, unchanged(), inbox]),
        ] {
            let mongo = Mongo::new(replies).await;
            let page = chats(&mongo, &owner, &redis).messages("room", offset, id, 2, offset != "-1").await.unwrap();
            assert_eq!(page, json!({"items":[],"total":1,"notificationUnread":3,"nextCursor":null,"read":null}));
            mongo.commands();
        }
    }

    #[test]
    fn archived_text_preserves_unedited_and_deleted_rows_and_hides_unrecoverable_edits() {
        let cutoff = parse_instant("2026-01-03T08:00:00Z").unwrap();
        for (deleted, edited, expected) in [
            ("now", "later", "unchanged"), ("", "", "unchanged"), ("", "later", "Message unavailable"),
        ] {
            let mut item = ChatMessage {
                text: "unchanged".into(), edited_at_iso: edited.into(), deleted_at_iso: deleted.into(),
                ..Default::default()
            };
            archived_text(&mut item, cutoff);
            assert_eq!(item.text, expected);
            if deleted.is_empty() {
                assert!(item.edited_at_iso.is_empty());
            }
        }
    }

    #[tokio::test]
    async fn offset_reads_do_not_clear_the_room_and_whole_reads_check_the_written_count() {
        let redis = Client::new("127.0.0.1:0").unwrap();
        let mut snapshot = room(3);
        snapshot.actor.remove("accountUserId");
        let mongo = Mongo::new(vec![
            cursor("chats",vec![doc! {"id":"room","ownerUserId":"v","unread":3}]),
            cursor("chatMessages",vec![doc! {"n":2}]), cursor("chatMessages",vec![doc! {"id":"m"}]),
            unchanged(), cursor("userNotifications",vec![doc! {"n":1}]),
        ]).await;
        let page = chats(&mongo, &snapshot.actor, &redis).messages("room", "1", "", 1, true).await.unwrap();
        assert!(page["read"].is_null());
        let calls = mongo.commands();
        assert_eq!(update(&calls[3]).get_document("q").unwrap().get_str("id").unwrap(), "m");
        snapshot.records[0].owner_user_id = "other".into();
        let mut rows = [ChatMessage { id: "m".into(), ..Default::default() }];
        let mongo = Mongo::new(vec![unchanged(), doc! {"ok":0,"code":13,"errmsg":"write"}]).await;
        let service = chats(&mongo, &snapshot.actor, &redis);
        assert_eq!(service.mark_read(&snapshot, &mut rows, "", true).await.unwrap_err(), STORAGE);
        assert_eq!(mongo.commands().len(), 2);

        let snapshot = room(0);
        let (redis, recorder) = crate::redis_test::recording(vec!["+1-0\r\n",":0\r\n"]).await;
        let mongo = Mongo::new(vec![unchanged(), updated(), doc! {"ok":1,"value":null}]).await;
        let service = chats(&mongo, &snapshot.actor, &redis);
        let read = service.mark_read(&snapshot, &mut rows, "", true).await.unwrap();
        assert_eq!(read["messageIds"], json!(["m"]));
        assert_eq!(read["unread"], 0);
        assert_eq!(mongo.commands().len(), 3);
        let writes = tokio::time::timeout(std::time::Duration::from_secs(3), recorder).await.unwrap().unwrap();
        assert_eq!(writes.len(), 2);
    }

    #[tokio::test]
    async fn counters_use_configured_context_and_skip_missing_owners_or_zero_changes() {
        let redis = Client::new("127.0.0.1:0").unwrap();
        let snapshot = room(1);
        let mongo = Mongo::new(vec![updated(), updated(), doc! {"ok":0,"code":13,"errmsg":"counter"}]).await;
        let mut service = chats(&mongo, &snapshot.actor, &redis);
        service.presentation.channels = &[("events","event"), ("groups","group")];
        service.adjust_counters(&Chat::default(), 1).await.unwrap();
        service.adjust_counters(snapshot.chat(), 0).await.unwrap();
        let mut chat = snapshot.chat().clone();
        for channel in ["group", "other"] {
            chat.channel_type = channel.into();
            service.adjust_counters(&chat, -1).await.unwrap();
        }
        assert_eq!(service.adjust_counters(&chat, 1).await.unwrap_err(), STORAGE);
        for (i, call) in mongo.commands().iter().enumerate() {
            let changes = update(call).get_document("u").unwrap().get_document("$inc").unwrap();
            let expected = if i == 2 { 1 } else { -1 };
            assert_eq!(changes.get_i32("activities.chats").unwrap(), expected);
            assert_eq!(changes.get_i32("activities.chat.all").unwrap(), expected);
            assert_eq!(changes.contains_key("activities.chat.groups"), i == 0);
        }
    }

    #[tokio::test]
    async fn notices_and_quotes_use_the_same_members_as_the_preview() {
        let redis = Client::new("127.0.0.1:0").unwrap();
        let owner = doc! {"userId":"me"};
        let notice = doc! {"id":"m","subjectUserId":"a","text":"joined.","sender":"System"};
        let alex = doc! {"userId":"a","name":" Alex ","blockedUserIds":["me"],"images":["photo"]};
        let blocked = doc! {"id":"s","sender":"Alex","senderAvatar":{"id":"a","initials":"A"},
            "clientId":"private","text":"hello","pinnedByUserId":"a","readBy":[{"id":"a"},{"id":"c"}],
            "reactions":[{"userId":"a"},{"userId":"c"}],"attachments":[{"ownerUserId":"a"},{"ownerUserId":"c"}]};
        let mut other = blocked.clone();
        other.insert("id","v");
        other.insert("senderAvatar",doc! {"id":"c"});
        let messages = cursor("chatMessages", vec![
            notice.clone(), doc! {"id":"n","replyTo":notice},
            doc! {"id":"p","replyTo":{"id":"t","senderId":"a","sender":"Alex","text":"Hello"}},
            doc! {"id":"q","deletedAtIso":"now","text":"hidden","subjectUserId":"a","replyTo":{"id":"m"}},
            doc! {"id":"r","replyTo":{"id":"t","senderId":"c","sender":"Chris","text":"Hello"}},
            blocked, other, doc! {"id":"d","deletedAtIso":"now","deletedByUserId":"a","deletedByName":"Alex"},
        ]);
        for (members, visible) in [(vec!["a","me"],true),(vec!["me"],false),(vec!["a"],false)] {
            let room = doc! {"id":"room","ownerUserId":"me","channelType":"event","memberIds":members};
            let mongo = Mongo::new(vec![
                cursor("chats",vec![room]), cursor("chatMessages",vec![doc! {"n":8}]),
                messages.clone(), cursor("users",vec![alex.clone(),doc! {"userId":"c"}]), cursor("userNotifications",vec![]),
            ]).await;
            let page = chats(&mongo,&owner,&redis).messages("room", "", "", 10, false).await.unwrap();
            let items = &page["items"];
            let expected = if visible { "Alex joined." } else { "A member joined." };
            assert_eq!(items[0]["text"], expected);
            assert_eq!(items[1]["replyTo"], json!({"id":"m","sender":"System","text":expected}));
            assert_eq!(items[2]["replyTo"], json!({"id":"t","sender":if visible {"Alex"} else {""},"text":"Hello"}));
            assert_eq!(items[3]["text"], "");
            assert!(items[3]["replyTo"].is_null());
            assert_eq!(items[4]["replyTo"]["sender"], "Chris");
            let blocked = &items[5];
            assert_eq!(blocked["text"], "hello");
            assert_eq!(blocked["senderId"], "");
            assert_eq!(blocked["clientId"], "");
            assert_eq!(blocked["senderHidden"].as_bool(), (!visible).then_some(true));
            assert_eq!(blocked["senderName"], if visible { "Alex" } else { "" });
            assert_eq!(blocked["senderImageUrl"], if visible { "photo" } else { "" });
            assert_eq!(blocked["pinnedByUserId"], "");
            for (key, field) in [("readBy","id"), ("reactions","userId")] {
                assert_eq!(blocked[key].as_array().unwrap().len(), 1);
                assert_eq!(blocked[key][0][field], "c");
            }
            assert_eq!(blocked["attachments"], json!([]));
            assert_eq!(items[6]["attachments"].as_array().unwrap().len(), 1);
            assert_eq!(items[6]["attachments"][0]["ownerUserId"], "c");
            assert_eq!(items[6]["senderId"], "c");
            assert_eq!(items[7]["deletedByName"], "");
            assert_eq!(items[7]["deletedByUserId"], "");
            assert!(!items.to_string().contains("subjectUserId"));
            let calls = mongo.commands();
            assert_eq!(calls[3].get_document("filter").unwrap(), &doc! {"userId":{"$in":["a","c"]}});
            assert_eq!(calls[3].get_document("projection").unwrap().get_i32("blockedUserIds"), Ok(1));
        }
    }

    #[tokio::test]
    async fn archive_keeps_nanosecond_cutoff_and_never_marks_read() {
        let redis = Client::new("127.0.0.1:0").unwrap();
        let owner = doc! {"userId":"me"};
        let sent = "2026-01-03T08:00:00Z";
        let first = "2026-01-03T08:00:01.100000001Z";
        let last = "2026-01-03T08:00:01.100000002Z";
        let item = doc! {
            "id":"m","chatId":"room","senderAvatar":{"id":"me"},"sentAtIso":sent,
            "text":"last","editedAtIso":last,"previousText":[
                {"text":"original"},{"text":"first","editedAtIso":first},{"text":"invalid","editedAtIso":"bad"}, null,
            ],
        };
        for (cutoff, expected) in [
            (sent, "original"), ("2026-01-03T10:00:01.1+02:00", "original"), (first, "first"), (last, "last"),
        ] {
            let room = doc! {"id":"room","ownerUserId":"me","archivedAtIso":cutoff};
            let mongo = Mongo::new(vec![
                cursor("chats", vec![]), cursor("chats", vec![room]),
                cursor("chatMessages", vec![doc! {"n":2}]), cursor("chatMessages", vec![item.clone()]),
                cursor("users", vec![owner.clone()]), cursor("userNotifications", vec![doc! {"n":2}]),
            ]).await;
            let page = chats(&mongo, &owner, &redis).messages("room", r#"{"id":"ignored"}"#, "", 1, true).await.unwrap();
            assert_eq!(page["items"][0]["text"], expected);
            assert_eq!(page["items"][0]["mine"], true);
            assert_eq!(page["read"], Value::Null);
            assert_eq!(page["notificationUnread"], 2);
            let anchor: Value = serde_json::from_str(page["nextCursor"].as_str().unwrap()).unwrap();
            assert_eq!(anchor, json!({"id":"m","at":sent}));
            let commands = mongo.commands();
            assert_eq!(commands[3].get_document("filter").unwrap(),
                &doc! {"chatId":"room","sentAtIso":{"$lte":cutoff}});
        }
    }
}
