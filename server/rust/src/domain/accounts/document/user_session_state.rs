#[derive(Clone, Default, PartialEq, serde::Serialize, serde::Deserialize)]
#[serde(default, rename_all = "camelCase")]
pub struct ActiveSession {
    #[serde(deserialize_with = "crate::common::null_default")]
    pub session_id: String,
    #[serde(deserialize_with = "crate::common::null_default")]
    pub client_label: String,
    #[serde(deserialize_with = "crate::common::null_default")]
    pub provider: String,
    #[serde(deserialize_with = "crate::common::null_default")]
    pub created_at_iso: String,
    #[serde(deserialize_with = "crate::common::null_default")]
    pub last_seen_at_iso: String,
    #[serde(deserialize_with = "crate::common::null_default")]
    pub media_token_hash: String,
    #[serde(deserialize_with = "crate::common::null_default")]
    pub access_token_hash: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub access_token_expires_at: Option<mongodb::bson::DateTime>,
    pub email_verified: bool,
}

impl UserSessionState {
    pub const COLLECTION: &'static str = "userSessionStates";
}
#[derive(Clone, Default, PartialEq, serde::Serialize, serde::Deserialize)]
#[serde(default, rename_all = "camelCase")]
pub struct UserSessionState {
    #[serde(rename = "_id")]
    pub id: String,
    #[serde(deserialize_with = "crate::common::null_default")]
    pub user_id: String,
    #[serde(deserialize_with = "crate::common::null_default")]
    pub active_sessions: Vec<ActiveSession>,
    #[serde(deserialize_with = "crate::common::null_default")]
    pub created_date: String,
    #[serde(deserialize_with = "crate::common::null_default")]
    pub updated_date: String,
}
