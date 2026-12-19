impl NotificationOutboxItem {
    pub const COLLECTION: &'static str = "notificationOutbox";
}
#[derive(Clone, Default, PartialEq, serde::Serialize, serde::Deserialize)]
#[serde(default, rename_all = "camelCase")]
pub struct NotificationOutboxItem {
    #[serde(deserialize_with = "crate::common::null_default")]
    pub base_group_id: String,
    #[serde(rename = "_id", with = "crate::common::mongo_id")]
    pub id: String,
    #[serde(
        skip_serializing_if = "String::is_empty",
        deserialize_with = "crate::common::null_default"
    )]
    pub sync_key: String,
    #[serde(deserialize_with = "crate::common::null_default")]
    pub notification_type: String,
    #[serde(deserialize_with = "crate::common::null_default")]
    pub entity_type: String,
    #[serde(deserialize_with = "crate::common::null_default")]
    pub entity_id: String,
    #[serde(deserialize_with = "crate::common::null_default")]
    pub recipient_scope: String,
    #[serde(deserialize_with = "crate::common::null_default")]
    pub recipient_user_ids: Vec<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub firebase_delivery_requested: Option<bool>,
    #[serde(deserialize_with = "crate::common::null_default")]
    pub firebase_devices:
        std::collections::BTreeMap<String, std::collections::BTreeMap<String, String>>,
    #[serde(deserialize_with = "crate::common::null_default")]
    pub delivery_strategy: String,
    #[serde(deserialize_with = "crate::common::null_default")]
    pub topic_name: String,
    #[serde(deserialize_with = "crate::common::null_default")]
    pub title: String,
    #[serde(deserialize_with = "crate::common::null_default")]
    pub body: String,
    #[serde(deserialize_with = "crate::common::null_default")]
    pub click_url: String,
    #[serde(deserialize_with = "crate::common::null_default")]
    pub icon_url: String,
    #[serde(deserialize_with = "crate::common::null_default")]
    pub badge_url: String,
    #[serde(deserialize_with = "crate::common::null_default")]
    pub tag: String,
    #[serde(deserialize_with = "crate::common::null_default")]
    pub payload: std::collections::BTreeMap<String, String>,
    #[serde(deserialize_with = "crate::common::null_default")]
    pub payload_hash: String,
    #[serde(deserialize_with = "crate::common::null_default")]
    pub collapse_key: String,
    #[serde(deserialize_with = "crate::common::null_default")]
    pub status: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub pending_counter_tracked: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub retry_count: Option<i32>,
    #[serde(deserialize_with = "crate::common::null_default")]
    pub next_retry_at: String,
    #[serde(deserialize_with = "crate::common::null_default")]
    pub locked_until: String,
    #[serde(deserialize_with = "crate::common::null_default")]
    pub last_error: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub token_success_count: Option<i32>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub token_failure_count: Option<i32>,
    #[serde(deserialize_with = "crate::common::null_default")]
    pub started_date: String,
    #[serde(deserialize_with = "crate::common::null_default")]
    pub sent_date: String,
    #[serde(deserialize_with = "crate::common::null_default")]
    pub created_date: String,
    #[serde(deserialize_with = "crate::common::null_default")]
    pub created_user: String,
    #[serde(deserialize_with = "crate::common::null_default")]
    pub updated_date: String,
    #[serde(deserialize_with = "crate::common::null_default")]
    pub updated_user: String,
}
