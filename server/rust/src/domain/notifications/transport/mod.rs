use super::NotificationIntent;
use crate::{
    common::transport::bounded,
    domain::platform::transport::{JobContext, valid_ids},
};
use serde::{Deserialize, Serialize};
pub const ENQUEUE: &str = "/_internal/v1/notifications/outbox/enqueue";
pub const ONCE: &str = "/_internal/v1/notifications/outbox/enqueue-once";
pub const MAX_REQUEST: usize = 1 << 20;
#[derive(Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Command {
    pub context: JobContext,
    pub operation_id: Option<String>,
    pub intent: Option<NotificationIntent>,
}
#[derive(Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Receipt {
    pub id: String,
    pub sync_key: Option<String>,
}
#[derive(Serialize, Deserialize)]
pub struct DeliveryResult {
    pub completed: bool,
    pub receipt: Option<Receipt>,
}
impl Command {
    pub fn valid(&self) -> bool {
        if !self.context.valid()
            || self
                .operation_id
                .as_deref()
                .is_some_and(|s| !bounded(s, 4096))
        {
            return false;
        }
        let Some(v) = &self.intent else { return true };
        [
            &v.r#type,
            &v.entity_type,
            &v.entity_id,
            &v.recipient_scope,
            &v.created_user,
        ]
        .iter()
        .all(|s| bounded(s, 512))
            && [&v.click_url, &v.icon_url, &v.badge_url, &v.tag]
                .iter()
                .all(|s| bounded(s, 4096))
            && valid_ids(&v.recipient_user_ids)
            && bounded(&v.title, 16384)
            && bounded(&v.body, 65536)
            && v.payload.len() <= 256
            && v.payload
                .iter()
                .all(|(k, s)| bounded(k, 512) && bounded(s, 16384))
    }
}
pub mod notification_privacy;
