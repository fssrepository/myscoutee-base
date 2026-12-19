#[derive(Clone, Default, PartialEq, serde::Serialize, serde::Deserialize)]
#[serde(default, rename_all = "camelCase")]
pub struct ChatUnreadVersionDto {
    #[serde(deserialize_with = "crate::common::null_default")]
    pub version: String,
}
