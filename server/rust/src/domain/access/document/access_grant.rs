impl AccessGrant {
    pub const COLLECTION: &'static str = "accessGrants";
}
#[derive(Clone, Default, PartialEq, serde::Serialize, serde::Deserialize)]
#[serde(default, rename_all = "camelCase")]
pub struct AccessGrant {
    #[serde(rename = "_id", with = "crate::common::mongo_id")]
    pub id: String,
    #[serde(
        skip_serializing_if = "String::is_empty",
        deserialize_with = "crate::common::null_default"
    )]
    pub sync_key: String,
    #[serde(deserialize_with = "crate::common::null_default")]
    pub subject_user_id: String,
    #[serde(deserialize_with = "crate::common::null_default")]
    pub resource_type: String,
    #[serde(deserialize_with = "crate::common::null_default")]
    pub resource_id: String,
    #[serde(deserialize_with = "crate::common::null_default")]
    pub permission: String,
    #[serde(deserialize_with = "crate::common::null_default")]
    pub effect: String,
    #[serde(deserialize_with = "crate::common::null_default")]
    pub expires_at_iso: String,
    #[serde(deserialize_with = "crate::common::null_default")]
    pub created_by_user_id: String,
    #[serde(deserialize_with = "crate::common::null_default")]
    pub created_date: String,
    #[serde(deserialize_with = "crate::common::null_default")]
    pub updated_date: String,
    #[serde(deserialize_with = "crate::common::null_default")]
    pub updated_user: String,
}
