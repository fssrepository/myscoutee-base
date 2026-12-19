use super::chat::Chats;
use serde_json::Value;
use std::time::Duration;

pub const CHAT_STREAM: &str = "activities:chat:messages";

impl Chats<'_> {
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
