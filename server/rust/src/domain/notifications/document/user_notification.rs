impl UserNotification {
    pub const COLLECTION: &'static str = "userNotifications";
}
#[derive(Clone, Default, PartialEq, serde::Serialize, serde::Deserialize)]
#[serde(default, rename_all = "camelCase")]
pub struct UserNotification {
    #[serde(rename = "_id", with = "crate::common::mongo_id")]
    pub id: String,
    #[serde(
        skip_serializing_if = "String::is_empty",
        deserialize_with = "crate::common::null_default"
    )]
    pub sync_key: String,
    #[serde(
        skip_serializing_if = "String::is_empty",
        deserialize_with = "crate::common::null_default"
    )]
    pub aggregation_key: String,
    #[serde(deserialize_with = "crate::common::null_default")]
    pub outbox_id: String,
    #[serde(deserialize_with = "crate::common::null_default")]
    pub recipient_user_id: String,
    #[serde(deserialize_with = "crate::common::null_default")]
    pub kind: String,
    #[serde(deserialize_with = "crate::common::null_default")]
    pub category: String,
    #[serde(deserialize_with = "crate::common::null_default")]
    pub title: String,
    #[serde(deserialize_with = "crate::common::null_default")]
    pub message: String,
    #[serde(deserialize_with = "crate::common::null_default")]
    pub sender_user_id: String,
    #[serde(deserialize_with = "crate::common::null_default")]
    pub action_path: String,
    #[serde(deserialize_with = "crate::common::null_default")]
    pub source_type: String,
    #[serde(deserialize_with = "crate::common::null_default")]
    pub source_id: String,
    #[serde(deserialize_with = "crate::common::null_default")]
    pub payload: std::collections::BTreeMap<String, String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub occurrence_count: Option<i32>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub revision: Option<i64>,
    #[serde(deserialize_with = "crate::common::null_default")]
    pub read_at_iso: String,
    #[serde(deserialize_with = "crate::common::null_default")]
    pub created_date: String,
    #[serde(deserialize_with = "crate::common::null_default")]
    pub created_user: String,
    #[serde(deserialize_with = "crate::common::null_default")]
    pub updated_date: String,
    #[serde(deserialize_with = "crate::common::null_default")]
    pub updated_user: String,
}
