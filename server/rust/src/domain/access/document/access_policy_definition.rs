impl AccessPolicyDefinition {
    pub const COLLECTION: &'static str = "accessPolicyDefinitions";
}
#[derive(Clone, Default, PartialEq, serde::Serialize, serde::Deserialize)]
#[serde(default, rename_all = "camelCase")]
pub struct AccessPolicyDefinition {
    #[serde(rename = "_id", with = "crate::common::mongo_id")]
    pub id: String,
    #[serde(
        skip_serializing_if = "String::is_empty",
        deserialize_with = "crate::common::null_default"
    )]
    pub sync_key: String,
    #[serde(deserialize_with = "crate::common::null_default")]
    pub policy_key: String,
    #[serde(deserialize_with = "crate::common::null_default")]
    pub permission: String,
    #[serde(deserialize_with = "crate::common::null_default")]
    pub resource_type: String,
    #[serde(deserialize_with = "crate::common::null_default")]
    pub required: Vec<String>,
    #[serde(deserialize_with = "crate::common::null_default")]
    pub any_of: Vec<String>,
    #[serde(deserialize_with = "crate::common::null_default")]
    pub status: String,
    #[serde(deserialize_with = "crate::common::null_default")]
    pub description: String,
    #[serde(deserialize_with = "crate::common::null_default")]
    pub created_date: String,
    #[serde(deserialize_with = "crate::common::null_default")]
    pub updated_date: String,
    #[serde(deserialize_with = "crate::common::null_default")]
    pub updated_user: String,
}
