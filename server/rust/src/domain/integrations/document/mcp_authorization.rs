impl McpAuthorization {
    pub const COLLECTION: &'static str = "mcpAuthorizations";
}
#[derive(Clone, Default, PartialEq, serde::Serialize, serde::Deserialize)]
#[serde(default, rename_all = "camelCase")]
pub struct McpAuthorization {
    #[serde(rename = "_id", with = "crate::common::mongo_id")]
    pub id: String,
    #[serde(deserialize_with = "crate::common::null_default")]
    pub kind: String,
    #[serde(deserialize_with = "crate::common::null_default")]
    pub client_id: String,
    #[serde(deserialize_with = "crate::common::null_default")]
    pub token_id: String,
    #[serde(deserialize_with = "crate::common::null_default")]
    pub owner_user_id: String,
    #[serde(deserialize_with = "crate::common::null_default")]
    pub resource: String,
    #[serde(deserialize_with = "crate::common::null_default")]
    pub redirect_uri: String,
    #[serde(deserialize_with = "crate::common::null_default")]
    pub challenge: String,
    #[serde(deserialize_with = "crate::common::null_default")]
    pub access_hash: String,
    #[serde(deserialize_with = "crate::common::null_default")]
    pub refresh_hash: String,
    #[serde(deserialize_with = "crate::common::null_default")]
    pub used_refresh_hashes: Vec<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub access_expires_at: Option<mongodb::bson::DateTime>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub expires_at: Option<mongodb::bson::DateTime>,
    pub revoked: bool,
}
