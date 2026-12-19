#[derive(Clone, Default, PartialEq, serde::Serialize, serde::Deserialize)]
#[serde(default, rename_all = "camelCase")]
pub struct ProfileIdentityDto {
    #[serde(deserialize_with = "crate::common::null_default")]
    pub user_id: String,
    #[serde(deserialize_with = "crate::common::null_default")]
    pub account_user_id: String,
    #[serde(deserialize_with = "crate::common::null_default")]
    pub workspace_group_id: String,
}
