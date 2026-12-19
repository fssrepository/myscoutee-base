#[derive(Clone, Default, PartialEq, serde::Serialize, serde::Deserialize)]
#[serde(default, rename_all = "camelCase")]
pub struct EmailSendRequest {
    #[serde(deserialize_with = "crate::common::null_default")]
    pub to_email: String,
    #[serde(deserialize_with = "crate::common::null_default")]
    pub to_name: String,
    #[serde(deserialize_with = "crate::common::null_default")]
    pub subject: String,
    #[serde(deserialize_with = "crate::common::null_default")]
    pub html_body: String,
    #[serde(deserialize_with = "crate::common::null_default")]
    pub text_body: String,
    #[serde(deserialize_with = "crate::common::null_default")]
    pub from_email: String,
    #[serde(deserialize_with = "crate::common::null_default")]
    pub from_name: String,
    #[serde(deserialize_with = "crate::common::null_default")]
    pub reply_to: String,
    #[serde(deserialize_with = "crate::common::null_default")]
    pub category: String,
    #[serde(deserialize_with = "crate::common::null_default")]
    pub metadata: std::collections::BTreeMap<String, String>,
}
