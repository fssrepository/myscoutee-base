#[derive(Clone, Default, PartialEq, serde::Serialize, serde::Deserialize)]
#[serde(default, rename_all = "camelCase")]
pub struct OperatorNotificationRecipientsDto {
    #[serde(deserialize_with = "crate::common::null_default")]
    pub users: Vec<String>,
    #[serde(deserialize_with = "crate::common::null_default")]
    pub bootstrap_email: String,
}
