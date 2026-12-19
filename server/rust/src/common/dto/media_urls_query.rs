#[derive(Clone, Default, PartialEq, serde::Serialize, serde::Deserialize)]
#[serde(default, rename_all = "camelCase")]
pub struct MediaUrlsQueryDto {
    #[serde(deserialize_with = "crate::common::null_default")]
    pub urls: Vec<String>,
}
