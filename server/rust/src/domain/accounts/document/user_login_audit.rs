impl UserLoginAudit {
    pub const COLLECTION: &'static str = "userLoginAudits";
}
#[derive(Clone, Default, PartialEq, serde::Serialize, serde::Deserialize)]
#[serde(default, rename_all = "camelCase")]
pub struct UserLoginAudit {
    #[serde(rename = "_id", with = "crate::common::mongo_id")]
    pub id: String,
    #[serde(deserialize_with = "crate::common::null_default")]
    pub attempt_id: String,
    #[serde(deserialize_with = "crate::common::null_default")]
    pub user_id: String,
    #[serde(deserialize_with = "crate::common::null_default")]
    pub session_id: String,
    #[serde(deserialize_with = "crate::common::null_default")]
    pub client_label: String,
    #[serde(deserialize_with = "crate::common::null_default")]
    pub browser: String,
    #[serde(deserialize_with = "crate::common::null_default")]
    pub operating_system: String,
    #[serde(deserialize_with = "crate::common::null_default")]
    pub device_type: String,
    #[serde(deserialize_with = "crate::common::null_default")]
    pub provider: String,
    #[serde(deserialize_with = "crate::common::null_default")]
    pub outcome: String,
    #[serde(deserialize_with = "crate::common::null_default")]
    pub source_address: String,
    #[serde(deserialize_with = "crate::common::null_default")]
    pub user_agent_hash: String,
    #[serde(deserialize_with = "crate::common::null_default")]
    pub attempted_at_iso: String,
}
