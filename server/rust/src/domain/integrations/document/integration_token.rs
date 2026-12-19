impl IntegrationToken {
    pub const COLLECTION: &'static str = "integrationTokens";
}
#[derive(Clone, Default, PartialEq, serde::Serialize, serde::Deserialize)]
#[serde(default, rename_all = "camelCase")]
pub struct IntegrationToken {
    #[serde(rename = "_id", with = "crate::common::mongo_id")]
    pub id: String,
    #[serde(deserialize_with = "crate::common::null_default")]
    pub owner_user_id: String,
    #[serde(deserialize_with = "crate::common::null_default")]
    pub name: String,
    #[serde(deserialize_with = "crate::common::null_default")]
    pub scope: String,
    #[serde(deserialize_with = "crate::common::null_default")]
    #[serde(skip_serializing_if = "String::is_empty")]
    pub redirect_uri: String,
    #[serde(deserialize_with = "crate::common::null_default")]
    #[serde(skip_serializing_if = "String::is_empty")]
    pub oauth_client_id: String,
    #[serde(deserialize_with = "crate::common::null_default")]
    pub token_hash: String,
    #[serde(deserialize_with = "crate::common::null_default")]
    pub token_prefix: String,
    #[serde(deserialize_with = "crate::common::null_default")]
    pub created_at_iso: String,
    #[serde(deserialize_with = "crate::common::null_default")]
    pub expires_at_iso: String,
    #[serde(deserialize_with = "crate::common::null_default")]
    #[serde(skip_serializing_if = "String::is_empty")]
    pub revoked_at_iso: String,
    #[serde(deserialize_with = "crate::common::null_default")]
    #[serde(skip_serializing_if = "String::is_empty")]
    pub claimed_client_id_hash: String,
    #[serde(deserialize_with = "crate::common::null_default")]
    #[serde(skip_serializing_if = "String::is_empty")]
    pub claimed_at_iso: String,
    #[serde(deserialize_with = "crate::common::null_default")]
    #[serde(skip_serializing_if = "String::is_empty")]
    pub claimed_address: String,
    #[serde(deserialize_with = "crate::common::null_default")]
    #[serde(skip_serializing_if = "String::is_empty")]
    pub last_used_at_iso: String,
}
