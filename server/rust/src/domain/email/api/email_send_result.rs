#[derive(Clone, Default, PartialEq, serde::Serialize, serde::Deserialize)]
#[serde(default, rename_all = "camelCase")]
pub struct EmailSendResult {
    pub accepted: bool,
    #[serde(deserialize_with = "crate::common::null_default")]
    #[serde(skip_serializing_if = "String::is_empty")]
    pub provider_message_id: String,
    #[serde(deserialize_with = "crate::common::null_default")]
    #[serde(skip_serializing_if = "String::is_empty")]
    pub error_message: String,
    pub outcome_unknown: bool,
    pub retryable: bool,
    pub retry_after_seconds: i64,
    pub suppressed: bool,
}

impl EmailSendResult {
    pub fn unknown(message: String) -> Self {
        Self {
            outcome_unknown: true,
            error_message: message,
            ..Default::default()
        }
    }
    pub fn retryable(message: String, after_seconds: i64) -> Self {
        Self {
            retryable: true,
            error_message: message,
            retry_after_seconds: after_seconds.max(0),
            ..Default::default()
        }
    }
    pub fn unsubscribed() -> Self {
        Self {
            suppressed: true,
            error_message: "Recipient unsubscribed.".into(),
            ..Default::default()
        }
    }
}
