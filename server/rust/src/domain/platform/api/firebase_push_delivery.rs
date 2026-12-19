#[derive(Clone, Default, PartialEq, serde::Serialize, serde::Deserialize)]
#[serde(default, rename_all = "camelCase")]
pub struct FirebaseBatchSendResult {
    pub success_count: i32,
    pub failure_count: i32,
    #[serde(deserialize_with = "crate::common::null_default")]
    pub responses: Vec<FirebaseTokenSendResult>,
}

#[derive(Clone, Default, PartialEq, serde::Serialize, serde::Deserialize)]
#[serde(default, rename_all = "camelCase")]
pub struct FirebaseTokenSendResult {
    pub successful: bool,
    #[serde(deserialize_with = "crate::common::null_default")]
    pub error_code: String,
}

#[derive(Clone, Default, PartialEq, serde::Serialize, serde::Deserialize)]
#[serde(default, rename_all = "camelCase")]
pub struct PushMessage {
    #[serde(deserialize_with = "crate::common::null_default")]
    pub token: String,
    #[serde(deserialize_with = "crate::common::null_default")]
    pub topic: String,
    #[serde(deserialize_with = "crate::common::null_default")]
    pub data: std::collections::BTreeMap<String, String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub web_push: Option<WebPush>,
}

#[derive(Clone, Default, PartialEq, serde::Serialize, serde::Deserialize)]
#[serde(default, rename_all = "camelCase")]
pub struct PushMulticast {
    #[serde(deserialize_with = "crate::common::null_default")]
    pub tokens: Vec<String>,
    #[serde(deserialize_with = "crate::common::null_default")]
    pub data: std::collections::BTreeMap<String, String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub web_push: Option<WebPush>,
}

#[derive(Clone, Default, PartialEq, serde::Serialize, serde::Deserialize)]
#[serde(default, rename_all = "camelCase")]
pub struct WebPush {
    #[serde(deserialize_with = "crate::common::null_default")]
    pub title: String,
    #[serde(deserialize_with = "crate::common::null_default")]
    pub body: String,
    #[serde(deserialize_with = "crate::common::null_default")]
    pub icon: String,
    #[serde(deserialize_with = "crate::common::null_default")]
    pub badge: String,
    #[serde(deserialize_with = "crate::common::null_default")]
    pub tag: String,
    pub timestamp_millis: i64,
    #[serde(deserialize_with = "crate::common::null_default")]
    pub urgency: String,
    #[serde(deserialize_with = "crate::common::null_default")]
    pub link: String,
}
