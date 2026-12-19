#[derive(Clone, Default, PartialEq, serde::Serialize, serde::Deserialize)]
#[serde(default, rename_all = "camelCase")]
pub struct SupportCaseAssigneeRecord {
    #[serde(deserialize_with = "crate::common::null_default")]
    pub user_id: String,
    #[serde(deserialize_with = "crate::common::null_default")]
    pub name: String,
    #[serde(deserialize_with = "crate::common::null_default")]
    pub initials: String,
}

#[derive(Clone, Default, PartialEq, serde::Serialize, serde::Deserialize)]
#[serde(default, rename_all = "camelCase")]
pub struct SupportCaseRecord {
    #[serde(deserialize_with = "crate::common::null_default")]
    pub status: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub assignee: Option<SupportCaseAssigneeRecord>,
    #[serde(deserialize_with = "crate::common::null_default")]
    pub updated_at_iso: String,
}
