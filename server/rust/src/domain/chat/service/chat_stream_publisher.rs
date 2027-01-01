use super::chat::Chats;
use crate::{
    common::distinct_ids,
    domain::{
        accounts::profile_strings,
        chat::{Chat, ChatMessage, mapper::chat_message as mapper},
    },
};
use axum::http::StatusCode;
use serde_json::{Map, Value};
use std::collections::HashSet;
use std::time::Duration;

pub const CHAT_STREAM: &str = "activities:chat:messages";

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
            let recipients = records.iter().filter(|room| !room.owner_user_id.is_empty())
                .map(|room| (room.owner_user_id.clone(), true.into())).collect();
            fields.insert("recipientIds".into(), Value::Object(recipients));
        }
        Ok((render(actor), event))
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
