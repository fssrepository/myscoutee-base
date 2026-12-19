impl HelpCenterGuideField {
    pub const COLLECTION: &'static str = "helpCenterGuideFields";
}
#[derive(Clone, Default, PartialEq, serde::Serialize, serde::Deserialize)]
#[serde(default, rename_all = "camelCase")]
pub struct HelpCenterGuideField {
    #[serde(rename = "_id", with = "crate::common::mongo_id")]
    pub document_id: String,
    #[serde(deserialize_with = "crate::common::null_default")]
    pub id: String,
    #[serde(deserialize_with = "crate::common::null_default")]
    pub screen_key: String,
    #[serde(deserialize_with = "crate::common::null_default")]
    pub group: String,
    #[serde(deserialize_with = "crate::common::null_default")]
    pub i18n_key: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub order: Option<i32>,
}
