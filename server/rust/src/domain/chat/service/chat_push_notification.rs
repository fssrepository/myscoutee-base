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

    pub(super) async fn notify_recipients(
        &self,
        records: &[Chat],
        id: &str,
        dto: &Value,
    ) -> Result<(), Error> {
        let field = |k: &str| dto[k].as_str().unwrap_or_default().trim();
        if records.is_empty() || field("senderGender").eq_ignore_ascii_case("system") {
            return Ok(());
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
            return Ok(());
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
            && sent.unix_timestamp_nanos() > 0
        {
            payload.insert(
                "timestampMillis".into(),
                (sent.unix_timestamp_nanos() / 1000000).to_string(),
            );
        }
        let query = url::form_urlencoded::Serializer::new(String::new())
            .append_pair("chatId", id)
            .append_pair("messageId", key)
            .finish();
        let outbox = Outbox {
            routing: self.notifications,
            db: self.db,
            demo: self.demo,
            firebase: self.firebase,
            group: None,
        };
        outbox
            .by_group(
                None,
                &NotificationIntent {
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
                },
                &self.notification_account(),
            )
            .await?;
        Ok(())
    }
}
