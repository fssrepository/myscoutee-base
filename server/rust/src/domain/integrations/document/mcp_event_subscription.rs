impl McpEventSubscription {
    pub const COLLECTION: &'static str = "mcpEventSubscriptions";
}
#[derive(Clone, Default, PartialEq, serde::Serialize, serde::Deserialize)]
#[serde(default, rename_all = "camelCase")]
pub struct McpEventSubscription {
    #[serde(rename = "_id", with = "crate::common::mongo_id")]
    pub id: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub version: Option<i64>,
    #[serde(deserialize_with = "crate::common::null_default")]
    pub owner_user_id: String,
    #[serde(deserialize_with = "crate::common::null_default")]
    pub token_id: String,
    #[serde(deserialize_with = "crate::common::null_default")]
    pub client_id: String,
    #[serde(deserialize_with = "crate::common::null_default")]
    pub grant_id: String,
    #[serde(deserialize_with = "crate::common::null_default")]
    pub name: String,
    #[serde(deserialize_with = "crate::common::null_default")]
    pub resource_id: String,
    #[serde(deserialize_with = "crate::common::null_default")]
    pub callback_url: String,
    #[serde(deserialize_with = "crate::common::null_default")]
    pub generation: String,
    pub enabled: bool,
    pub truncated: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub expires_at: Option<mongodb::bson::DateTime>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub delete_after: Option<mongodb::bson::DateTime>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub verified_until: Option<mongodb::bson::DateTime>,
    #[serde(deserialize_with = "crate::common::null_default")]
    pub secret_hash: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub secret: Option<crate::domain::platform::EncryptedSecret>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub previous_secret: Option<crate::domain::platform::EncryptedSecret>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub previous_secret_until: Option<mongodb::bson::DateTime>,
}
