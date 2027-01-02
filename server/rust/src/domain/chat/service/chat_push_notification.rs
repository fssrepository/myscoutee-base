use super::chat::Chats;
use crate::{
    common::{bootstrap::Error, distinct_ids, first_non_blank, parse_instant},
    domain::{
        chat::Chat,
        notifications::{NotificationIntent, Outbox},
    },
};
use serde_json::Value;
use std::collections::BTreeMap;

impl Chats<'_> {
    pub(super) async fn notify_access(
        &self,
        session: &mut mongodb::ClientSession,
        actor: &str,
        target: &str,
        row: &crate::domain::chat::ContactChatAccess,
    ) -> Result<(), Error> {
        use crate::domain::notifications::service::notification_outbox::hash;
        let version = row.version.ok_or("missing decision version")?;
        let previous = if version == 0 {
            "null".to_owned()
        } else {
            (version - 1).to_string()
        };
        let operation = format!("contact-access:{}", hash(&format!("{}@{previous}", row.id)));
        let status = if row.status == "pending" {
            "requested"
        } else {
            row.status.as_str()
        };
        let kind = format!("contact-chat-{status}");
        let body = format!("notification.kind.{kind}.message");
        let intent = NotificationIntent {
            r#type: kind.clone(),
            entity_type: "contact".into(),
            entity_id: row.id.clone(),
            recipient_scope: "users".into(),
            recipient_user_ids: vec![target.into()],
            tag: format!("{kind}-{}", row.id),
            created_user: actor.into(),
            body: body.clone(),
            payload: BTreeMap::from([
                ("notification_message_key".into(), body),
                ("senderUserId".into(), actor.into()),
                ("contactUserId".into(), actor.into()),
                ("requestVersion".into(), version.to_string()),
            ]),
            ..Default::default()
        };
        let outbox = Outbox {
            routing: self.notifications,
            db: self.db,
            demo: self.demo,
            firebase: self.firebase,
            group: None,
        };
        outbox
            .enqueue_in_session(
                Some(&operation),
                &intent,
                &self.notification_account(),
                Some(session),
            )
            .await?;
        Ok(())
    }

    fn chat_notification(
        &self,
        records: &[Chat],
        id: &str,
        dto: &Value,
    ) -> Option<NotificationIntent> {
        let field = |k: &str| dto[k].as_str().unwrap_or_default().trim();
        if records.is_empty() || field("senderGender").eq_ignore_ascii_case("system") {
            return None;
        }
        let (sender, name, text, key) = (
            field("senderId"),
            field("senderName"),
            field("text"),
            field("id"),
        );
        let recipients: Vec<String> = distinct_ids(records.iter().flat_map(|chat| {
            std::iter::once(chat.owner_user_id.as_str())
                .chain(chat.member_ids.iter().map(String::as_str))
        }))
        .into_iter()
        .filter(|member| member != sender && !self.sessions.connected(self.demo, id, member))
        .collect();
        if recipients.is_empty() {
            return None;
        }
        let title = first_non_blank([records[0].title.as_str(), name, "Chat"]).unwrap_or("Chat");
        let preview = if text.encode_utf16().count() > 140 {
            format!(
                "{}...",
                String::from_utf16_lossy(&text.encode_utf16().take(137).collect::<Vec<_>>())
            )
        } else {
            text.to_owned()
        };
        let body = match (name.is_empty(), preview.is_empty()) {
            (false, false) => format!("{name}: {preview}"),
            (false, true) => format!("{name} sent a message."),
            (true, true) => "New chat message".to_owned(),
            _ => preview,
        };
        let mut payload: BTreeMap<String, String> = [
            ("chatId", id),
            ("messageId", key),
            ("senderId", sender),
            ("senderName", name),
            ("chatTitle", title),
            ("text", text),
        ]
        .into_iter()
        .map(|(k, v)| (k.to_owned(), v.to_owned()))
        .collect();
        if let Some(sent) = parse_instant(field("sentAtIso"))
            && sent.unix_timestamp_nanos() >= 1_000_000
        {
            payload.insert(
                "timestampMillis".into(),
                (sent.unix_timestamp_nanos() / 1000000).to_string(),
            );
        }
        let query = crate::domain::notifications::service::notification_query(
            url::form_urlencoded::Serializer::new(String::new())
                .append_pair("chatId", id)
                .append_pair("messageId", key)
                .finish(),
        );
        Some(NotificationIntent {
            r#type: "chat-message".into(),
            entity_type: "chat".into(),
            entity_id: id.into(),
            recipient_scope: "chat-members".into(),
            recipient_user_ids: recipients,
            title: title.into(),
            body,
            click_url: format!("/game?{query}"),
            icon_url: field("senderImageUrl").into(),
            tag: format!("chat-{id}"),
            payload,
            created_user: sender.into(),
            ..Default::default()
        })
    }

    pub(super) async fn notify_recipients(
        &self,
        records: &[Chat],
        id: &str,
        dto: &Value,
    ) -> Result<(), Error> {
        let Some(intent) = self.chat_notification(records, id, dto) else {
            return Ok(());
        };
        let outbox = Outbox {
            routing: self.notifications,
            db: self.db,
            demo: self.demo,
            firebase: self.firebase,
            group: None,
        };
        outbox
            .by_group(None, &intent, &self.notification_account())
            .await?;
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use super::super::test_support::chats;
    use crate::{common::redis::Client, domain::chat::ContactChatAccess, mongo_test::{Mongo, cursor}};
    use mongodb::bson::doc;
    use serde_json::json;

    #[tokio::test]
    async fn preview_keeps_the_full_payload_and_uses_positive_milliseconds() {
        let mongo = Mongo::new(vec![]).await;
        let redis = Client::new("127.0.0.1:0").unwrap();
        let profile = doc! {"userId":"me"};
        let service = chats(&mongo, &profile, &redis);
        let rooms = [Chat {
            owner_user_id: "offline".into(),
            member_ids: vec!["me".into(), " offline ".into(), "online".into()],
            ..Default::default()
        }];
        let (_, _live) = service.sessions.register(false, "room +~*", "online");
        let timestamp = "2026-01-01T01:00:00+01:00";
        for (name, text, at, body, ms) in [
            ("Ada", "x".repeat(140), timestamp, format!("Ada: {}", "x".repeat(140)), Some("1767225600000")),
            ("Ada", "x".repeat(141), timestamp, format!("Ada: {}...", "x".repeat(137)), Some("1767225600000")),
            ("Ada", format!("{}😀abc", "x".repeat(136)), timestamp, format!("Ada: {}�...", "x".repeat(136)), Some("1767225600000")),
            ("Ada", "".into(), "bad", "Ada sent a message.".into(), None),
            ("", "hello".into(), "1970-01-01T00:00:00.000999Z", "hello".into(), None),
            ("", "".into(), "", "New chat message".into(), None),
        ] {
            let event = json!({"senderId":"me","senderName":name,"id":"m 1","text":text,"sentAtIso":at,"senderImageUrl":" icon "});
            let intent = service.chat_notification(&rooms, "room +~*", &event).unwrap();
            assert_eq!(intent.body, body);
            assert_eq!(intent.title, if name.is_empty() { "Chat" } else { name });
            assert_eq!(intent.payload["text"], text);
            assert_eq!(intent.payload.get("timestampMillis").map(String::as_str), ms);
            assert_eq!(intent.recipient_user_ids, ["offline"]);
            assert_eq!(intent.icon_url, "icon");
            assert_eq!(intent.click_url, "/game?chatId=room+%2B~%2A&messageId=m+1");
        }
        assert!(mongo.commands().is_empty());
    }

    #[tokio::test]
    async fn skip_connected_blocked_and_system_recipients_and_report_storage_failure() {
        let blocked = || cursor("users", vec![doc! {"userId":"me","blockedUserIds":["peer"]}]);
        let mongo = Mongo::new(vec![
            blocked(),
            cursor("users", vec![doc! {"userId":"peer","blockedUserIds":["me"]}]),
            doc! {"ok":0,"code":8,"errmsg":"offline"},
            blocked(),
            blocked(),
        ]).await;
        let redis = Client::new("127.0.0.1:0").unwrap();
        let profile = doc! {"userId":"me"};
        let service = chats(&mongo, &profile, &redis);
        let rooms = [Chat { owner_user_id: "peer".into(), title: " Team ".into(), ..Default::default() }];
        let event = json!({"senderId":"me","text":"hello"});
        service.notify_recipients(&[], "room", &event).await.unwrap();
        service.notify_recipients(&rooms, "room", &json!({"senderGender":"SYSTEM"})).await.unwrap();
        let (_, live) = service.sessions.register(false, "room", "peer");
        service.notify_recipients(&rooms, "room", &event).await.unwrap();
        drop(live);
        assert_eq!(service.chat_notification(&rooms, "room", &event).unwrap().title, "Team");
        for _ in 0..2 {
            service.notify_recipients(&rooms, "room", &event).await.unwrap();
        }
        assert!(service.notify_recipients(&rooms, "room", &event).await.is_err());
        let mut session = mongo.db.client().start_session().await.unwrap();
        let mut row = ContactChatAccess { id: "pair".into(), ..Default::default() };
        assert!(service.notify_access(&mut session, "me", "peer", &row).await.is_err());
        for (version, status) in [(0, "pending"), (1, "approved")] {
            row.version = Some(version);
            row.status = status.into();
            service.notify_access(&mut session, "me", "peer", &row).await.unwrap();
        }
        let log = mongo.commands();
        assert_eq!(log.len(), 5);
        assert!(log.iter().all(|cmd| cmd.get_str("find") == Ok("users")));
    }
}
