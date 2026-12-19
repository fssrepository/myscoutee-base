#[derive(Clone, Default, PartialEq, serde::Serialize, serde::Deserialize)]
#[serde(default, rename_all = "camelCase")]
pub struct I18nBundleResponseDto {
    #[serde(deserialize_with = "crate::common::null_default")]
    pub lang: String,
    #[serde(deserialize_with = "crate::common::null_default")]
    pub version: String,
    #[serde(deserialize_with = "crate::common::null_default")]
    pub data: Option<std::collections::BTreeMap<String, String>>,
}
