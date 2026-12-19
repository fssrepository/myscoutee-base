impl I18nMessage {
    pub const COLLECTION: &'static str = "i18n_messages";
}
#[derive(Clone, Default, PartialEq, serde::Serialize, serde::Deserialize)]
#[serde(default, rename_all = "camelCase")]
pub struct I18nMessage {
    #[serde(rename = "_id", with = "crate::common::mongo_id")]
    pub id: String,
    #[serde(deserialize_with = "crate::common::null_default")]
    pub key: String,
    #[serde(deserialize_with = "crate::common::null_default")]
    pub lang: String,
    #[serde(deserialize_with = "crate::common::null_default")]
    pub value: String,
}
