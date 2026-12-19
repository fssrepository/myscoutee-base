#[derive(Clone, Default, PartialEq, serde::Serialize, serde::Deserialize)]
#[serde(default, rename_all = "camelCase")]
pub struct Consent {
    #[serde(deserialize_with = "crate::common::null_default")]
    pub id: String,
    #[serde(deserialize_with = "crate::common::null_default")]
    pub user_id: String,
    #[serde(deserialize_with = "crate::common::null_default")]
    pub revision_id: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub revision_version: Option<i32>,
    #[serde(deserialize_with = "crate::common::null_default")]
    pub approved_optional_section_ids: Vec<String>,
    #[serde(deserialize_with = "crate::common::null_default")]
    pub accepted_at_iso: String,
    #[serde(deserialize_with = "crate::common::null_default")]
    pub updated_at_iso: String,
    #[serde(deserialize_with = "crate::common::null_default")]
    pub source: String,
}
