impl ContactChatAccess {
    pub const COLLECTION: &'static str = "chatAccess";
}
#[derive(Clone, Default, PartialEq, serde::Serialize, serde::Deserialize)]
#[serde(default, rename_all = "camelCase")]
pub struct ContactChatAccess {
    #[serde(rename = "_id", with = "crate::common::mongo_id")]
    pub id: String,
    #[serde(deserialize_with = "crate::common::null_default")]
    pub left_user_id: String,
    #[serde(deserialize_with = "crate::common::null_default")]
    pub right_user_id: String,
    #[serde(deserialize_with = "crate::common::null_default")]
    pub requested_by: String,
    #[serde(deserialize_with = "crate::common::null_default")]
    pub status: String,
    #[serde(deserialize_with = "crate::common::null_default")]
    pub requested_at_iso: String,
    pub decided_at_iso: Option<String>,
    #[serde(deserialize_with = "crate::common::null_default", skip_serializing_if = "String::is_empty")]
    pub event_id: String,
    #[serde(deserialize_with = "crate::common::null_default", skip_serializing_if = "String::is_empty")]
    pub message: String,
    #[serde(deserialize_with = "crate::common::null_default", skip_serializing_if = "String::is_empty")]
    pub group_chat_id: String,
    #[serde(deserialize_with = "crate::common::null_default", skip_serializing_if = "String::is_empty")]
    pub expires_at_iso: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub version: Option<i64>,
}
