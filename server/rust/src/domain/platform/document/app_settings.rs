impl AppSettings {
    pub const COLLECTION: &'static str = "appSettings";
}
#[derive(Clone, Default, PartialEq, serde::Serialize, serde::Deserialize)]
#[serde(default, rename_all = "camelCase")]
pub struct AppSettings {
    #[serde(rename = "_id", with = "crate::common::mongo_id")]
    pub id: String,
    #[serde(deserialize_with = "crate::common::null_default")]
    pub settings_key: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub admin_access_enabled: Option<bool>,
    #[serde(deserialize_with = "crate::common::null_default")]
    pub admin_emails: Vec<String>,
    #[serde(deserialize_with = "crate::common::null_default")]
    pub created_date: String,
    #[serde(deserialize_with = "crate::common::null_default")]
    pub updated_date: String,
}
