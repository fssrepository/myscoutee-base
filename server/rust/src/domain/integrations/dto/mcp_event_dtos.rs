#[derive(Clone, Default, PartialEq, serde::Serialize, serde::Deserialize)]
#[serde(default, rename_all = "camelCase")]
pub struct Delivery {
    #[serde(deserialize_with = "crate::common::null_default")]
    pub mode: String,
    #[serde(deserialize_with = "crate::common::null_default")]
    pub url: String,
    #[serde(deserialize_with = "crate::common::null_default")]
    pub secret: String,
}

#[derive(Clone, Default, PartialEq, serde::Serialize, serde::Deserialize)]
#[serde(default, rename_all = "camelCase")]
pub struct Failure {
    pub code: i32,
    #[serde(deserialize_with = "crate::common::null_default")]
    pub message: String,
    #[serde(deserialize_with = "crate::common::null_default")]
    pub data: std::collections::BTreeMap<String, String>,
}

#[derive(Clone, Default, PartialEq, serde::Serialize, serde::Deserialize)]
#[serde(default, rename_all = "camelCase")]
pub struct Request {
    #[serde(deserialize_with = "crate::common::null_default")]
    pub name: String,
    #[serde(deserialize_with = "crate::common::null_default")]
    pub arguments: std::collections::BTreeMap<String, serde_json::Value>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub delivery: Option<Delivery>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub ttl_ms: Option<i64>,
    pub cursor: Option<String>,
}

#[derive(Clone, Default, PartialEq, serde::Serialize, serde::Deserialize)]
#[serde(default, rename_all = "camelCase")]
pub struct Subscribed {
    #[serde(deserialize_with = "crate::common::null_default")]
    pub id: String,
    #[serde(deserialize_with = "crate::common::null_default")]
    pub refresh_before: String,
    pub cursor: Option<String>,
    pub truncated: bool,
}

impl std::fmt::Debug for Delivery {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(f, "Delivery[mode={}, credentials=redacted]", self.mode)
    }
}
