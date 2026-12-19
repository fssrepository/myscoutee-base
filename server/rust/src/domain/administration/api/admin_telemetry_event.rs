#[derive(Clone, Default, PartialEq, serde::Serialize, serde::Deserialize)]
#[serde(default, rename_all = "camelCase")]
pub struct AdminTelemetryEvent {
    #[serde(deserialize_with = "crate::common::null_default")]
    pub event_key: String,
    #[serde(deserialize_with = "crate::common::null_default")]
    pub domain: String,
    #[serde(deserialize_with = "crate::common::null_default")]
    pub entity_id: String,
    #[serde(deserialize_with = "crate::common::null_default")]
    pub actor_user_id: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub amount: Option<i64>,
    #[serde(deserialize_with = "crate::common::null_default")]
    pub occurred_at_iso: String,
    #[serde(deserialize_with = "crate::common::null_default")]
    pub tags: std::collections::BTreeMap<String, String>,
}
