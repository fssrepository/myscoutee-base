#[derive(Clone, Default, PartialEq, serde::Serialize, serde::Deserialize)]
#[serde(default, rename_all = "camelCase")]
pub struct ChatMessageMediaVisibilityDto {
    #[serde(deserialize_with = "crate::common::null_default")]
    pub chat_id: String,
    #[serde(deserialize_with = "crate::common::null_default")]
    pub deleted_at_iso: String,
}
