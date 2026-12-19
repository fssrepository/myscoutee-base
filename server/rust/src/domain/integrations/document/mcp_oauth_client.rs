impl McpOAuthClient {
    pub const COLLECTION: &'static str = "mcpOAuthClients";
}
#[derive(Clone, Default, PartialEq, serde::Serialize, serde::Deserialize)]
#[serde(default, rename_all = "camelCase")]
pub struct McpOAuthClient {
    #[serde(rename = "_id", with = "crate::common::mongo_id")]
    pub id: String,
    #[serde(deserialize_with = "crate::common::null_default")]
    pub name: String,
    #[serde(deserialize_with = "crate::common::null_default")]
    pub redirect_uris: Vec<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub created_at: Option<mongodb::bson::DateTime>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub expires_at: Option<mongodb::bson::DateTime>,
}
