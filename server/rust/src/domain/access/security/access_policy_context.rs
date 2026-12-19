#[derive(Clone, Default, PartialEq, serde::Serialize, serde::Deserialize)]
#[serde(default, rename_all = "camelCase")]
pub struct AccessPolicyContext {
    #[serde(deserialize_with = "crate::common::null_default")]
    pub actor_user_id: String,
    #[serde(deserialize_with = "crate::common::null_default")]
    pub subject_user_id: String,
    #[serde(deserialize_with = "crate::common::null_default")]
    pub permission: String,
    #[serde(deserialize_with = "crate::common::null_default")]
    pub resource_type: String,
    #[serde(deserialize_with = "crate::common::null_default")]
    pub resource_id: String,
}
