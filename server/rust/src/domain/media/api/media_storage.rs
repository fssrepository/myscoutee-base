#[derive(Clone, Default, PartialEq, serde::Serialize, serde::Deserialize)]
#[serde(default, rename_all = "camelCase")]
pub struct StoredImageSet {
    #[serde(deserialize_with = "crate::common::null_default")]
    pub image_url: String,
    #[serde(deserialize_with = "crate::common::null_default")]
    pub original_url: String,
    #[serde(deserialize_with = "crate::common::null_default")]
    pub small_url: String,
    #[serde(deserialize_with = "crate::common::null_default")]
    pub medium_url: String,
    #[serde(deserialize_with = "crate::common::null_default")]
    pub large_url: String,
}

#[derive(Clone, Default, PartialEq, serde::Serialize, serde::Deserialize)]
#[serde(default, rename_all = "camelCase")]
pub struct StoredMediaObject {
    #[serde(deserialize_with = "crate::common::null_default")]
    pub bytes: Vec<u8>,
    #[serde(deserialize_with = "crate::common::null_default")]
    pub content_type: String,
}
