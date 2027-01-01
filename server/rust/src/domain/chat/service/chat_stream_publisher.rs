use super::chat::Chats;
use crate::{
    common::distinct_ids,
    domain::{
        accounts::profile_strings,
        chat::{Chat, ChatMessage, mapper::chat_message as mapper},
    },
};
use axum::http::StatusCode;
use futures_util::TryStreamExt;
use mongodb::bson::{Document, doc};
use serde_json::{Map, Value};
use std::collections::HashSet;
use std::time::Duration;

pub const CHAT_STREAM: &str = "activities:chat:messages";

fn room_recipients(rooms: &[Chat]) -> Map<String, Value> {
    rooms.iter().filter(|room| !room.owner_user_id.is_empty())
        .map(|room| (room.owner_user_id.clone(), true.into())).collect()
}

impl Chats<'_> {
    pub(super) async fn message_delivery(
        &self, message: &ChatMessage, actor: &str, records: &[Chat],
    ) -> Result<(Value, Value), StatusCode> {
        let ids: HashSet<_> = mapper::profile_ids(std::slice::from_ref(message)).into_iter().collect();
        let members = distinct_ids(records.iter().flat_map(|room| {
            room.member_ids.iter().map(String::as_str).chain([room.owner_user_id.as_str()])
        }));
        let profiles = self.access_profiles(ids.iter().chain(&members).map(String::as_str).chain([actor]).collect()).await?;
        let render = |id| mapper::message_for_members(message, id, &profiles, self.presentation.system_text, &members);
        let mut event = render("");
        let fields = event.as_object_mut().expect("message DTO");
        fields.remove("mine");
        fields.insert("type".into(), "message".into());
        fields.insert("chatId".into(), message.chat_id.clone().into());

        let mut affected = HashSet::new();
        for (id, person) in &profiles {
            for peer in profile_strings(person, "blockedUserIds") {
                if ids.contains(&peer) {
                    affected.insert(id.clone());
                }
                if ids.contains(id) {
                    affected.insert(peer);
                }
            }
        }
        let views: Map<_, _> = members.iter().filter(|id| affected.contains(*id) && profiles.contains_key(*id))
            .map(|id| (id.clone(), render(id))).collect();
        if !views.is_empty() {
            fields.insert("viewerMessages".into(), Value::Object(views));
        }
        if records.first().is_some_and(|room| room.channel_type == "contact") {
            fields.insert("recipientIds".into(), Value::Object(room_recipients(records)));
        }
        Ok((render(actor), event))
    }

    async fn activity_recipients(&self, rooms: &[Chat], sender: &str) -> mongodb::error::Result<Map<String, Value>> {
        let mut recipients = room_recipients(rooms);
        if rooms.is_empty() || (rooms[0].channel_type == "contact" && !rooms[0].contact_group && rooms.len() <= 2) {
            return Ok(recipients);
        }
        let owners: Vec<_> = recipients.keys().cloned().collect();
        let mut users = self.db.collection::<Document>("users").find(doc! {"$or":[
            {"userId":sender},{"userId":{"$in":owners},"blockedUserIds":sender}
        ]}).projection(doc! {"userId":1,"blockedUserIds":1}).await?;
        while let Some(user) = users.try_next().await? {
            let id = super::super::mapper::chat::text(&user, "userId");
            if id == sender {
                for peer in profile_strings(&user, "blockedUserIds") {
                    recipients.remove(&peer);
                }
            } else {
                recipients.remove(id);
            }
        }
        Ok(recipients)
    }

    pub(super) async fn publish_activity(&self, rooms: &[Chat], mut event: Value) {
        let Some(sender) = event["senderId"].as_str() else { return };
        let Ok(recipients) = self.activity_recipients(rooms, sender).await else { return };
        if !recipients.is_empty() {
            event["recipientIds"] = Value::Object(recipients);
            self.publish(event).await;
        }
    }

    pub(super) async fn publish(&self, event: Value) {
        if self
            .redis
            .append_session_payload(CHAT_STREAM, &event.to_string(), self.demo)
            .await
            .is_err()
            || self
                .redis
                .trim_by_age(CHAT_STREAM, Duration::from_secs(30 * 86400))
                .await
                .is_err()
        {
            eprintln!(
                "Unable to publish chat stream event for chat {}.",
                event["chatId"]
            );
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use super::super::test_support::chats;
    use crate::{common::redis::Client, domain::chat::ChatAvatarRecord, mongo_test::{Mongo, cursor}};
    use mongodb::bson::doc;
    use serde_json::json;

    #[tokio::test]
    async fn activity_publishes_only_allowed_owners_and_trims_after_success() {
        use crate::redis_test::recording;
        let actor = doc! {"userId":"a"};
        let rooms = [Chat { owner_user_id: "a".into(), channel_type: "contact".into(), ..Default::default() }];
        for replies in [
            vec!["+1-0\r\n", ":0\r\n"], vec!["-ERR write\r\n"], vec!["+1-0\r\n", "-ERR trim\r\n"],
        ] {
            let count = replies.len();
            let (redis, recorder) = recording(replies).await;
            let mongo = Mongo::new(vec![]).await;
            let service = chats(&mongo, &actor, &redis);
            let event = json!({"chatId":"room","senderId":"a","type":"typing","typing":true});
            service.publish_activity(&rooms, event.clone()).await;
            let writes = tokio::time::timeout(Duration::from_secs(3), recorder).await.unwrap().unwrap();
            assert_eq!(writes.len(), count);
            assert_eq!(&writes[0][..4], ["XADD", CHAT_STREAM, "*", "payload"]);
            let mut expected = event;
            expected["recipientIds"] = json!({"a":true});
            assert_eq!(serde_json::from_str::<Value>(&writes[0][4]).unwrap(), expected);
            assert_eq!(&writes[0][5..], ["demo", "false"]);
            if count > 1 {
                assert_eq!(&writes[1][..3], ["XTRIM", CHAT_STREAM, "MINID"]);
            }
        }
    }

    #[tokio::test]
    async fn activity_filters_current_blocks_and_skips_failed_lookups() {
        let actor = doc! {"userId":"s","blockedUserIds":["a"]};
        let mongo = Mongo::new(vec![
            cursor("users", vec![actor.clone(), doc! {"userId":"b","blockedUserIds":["s"]}]),
            cursor("users", vec![actor.clone()]),
            doc! {"ok":0,"code":13,"errmsg":"read"},
        ]).await;
        let redis = Client::new("127.0.0.1:0").unwrap();
        let service = chats(&mongo, &actor, &redis);
        let mut rooms = ["s","a","b","c"].map(|id| Chat {
            owner_user_id: id.into(), channel_type: "contact".into(), ..Default::default()
        });
        assert!(service.activity_recipients(&[], "s").await.unwrap().is_empty());
        assert_eq!(Value::Object(service.activity_recipients(&rooms[..2], "s").await.unwrap()), json!({"s":true,"a":true}));
        assert_eq!(Value::Object(service.activity_recipients(&rooms, "s").await.unwrap()), json!({"s":true,"c":true}));
        rooms[0].contact_group = true;
        assert_eq!(Value::Object(service.activity_recipients(&rooms[..2], "s").await.unwrap()), json!({"s":true}));
        rooms[0].channel_type = "event".into();
        service.publish_activity(&rooms, json!({"senderId":"s","type":"typing"})).await;
        service.publish_activity(&[], json!({"senderId":"s","type":"read"})).await;
        service.publish_activity(&[], json!({})).await;
        let calls = mongo.commands();
        assert_eq!(calls.len(), 3);
        let query = calls[0].get_document("filter").unwrap().get_array("$or").unwrap();
        assert_eq!(query[1].as_document().unwrap().get_str("blockedUserIds").unwrap(), "s");
    }

    #[tokio::test]
    async fn only_affected_members_get_private_views_and_only_owners_receive_contacts() {
        let actor = doc! {"userId":"a","blockedUserIds":["s"]};
        let users = vec![
            doc! {"userId":"s","blockedUserIds":["c","outside"]}, actor.clone(),
            doc! {"userId":"b"}, doc! {"userId":"c"}, doc! {"userId":"other","blockedUserIds":["b"]},
        ];
        let mongo = Mongo::new(vec![cursor("users", users.clone()), cursor("users", users),
            doc! {"ok":0,"code":13,"errmsg":"read"}]).await;
        let redis = Client::new("127.0.0.1:0").unwrap();
        let service = chats(&mongo, &actor, &redis);
        let rooms = ["a","b","c"].map(|id| Chat {
            owner_user_id: id.into(), channel_type: "contact".into(), member_ids: vec!["other".into()],
            ..Default::default()
        });
        let message = ChatMessage {
            id: "m".into(), chat_id: "room".into(), sender: "Alex".into(), client_id: "private".into(),
            sender_avatar: Some(ChatAvatarRecord { id: "s".into(), ..Default::default() }),
            text: "shared".into(), ..Default::default()
        };
        let (view, event) = service.message_delivery(&message, "a", &rooms).await.unwrap();
        assert_eq!(event["senderName"], "Alex");
        assert!(event.get("mine").is_none());
        assert_eq!(event["recipientIds"], json!({"a":true,"b":true,"c":true}));
        assert_eq!(event["viewerMessages"], json!({"a":view,"c":view}));
        assert_eq!(view["senderHidden"], true);
        assert_eq!(view["clientId"], "");
        let (_, shared) = service.message_delivery(&message, "b", &[]).await.unwrap();
        assert!(shared.get("viewerMessages").is_none());
        assert!(shared.get("recipientIds").is_none());
        assert_eq!(service.message_delivery(&message, "b", &rooms).await.unwrap_err(), StatusCode::SERVICE_UNAVAILABLE);
        assert_eq!(mongo.commands().len(), 3);
    }
}
