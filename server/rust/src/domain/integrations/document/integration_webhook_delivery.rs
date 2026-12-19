impl IntegrationWebhookDelivery {
    pub const COLLECTION: &'static str = "integrationWebhookDeliveries";
}
#[derive(Clone, Default, PartialEq, serde::Serialize, serde::Deserialize)]
#[serde(default, rename_all = "camelCase")]
pub struct IntegrationWebhookDelivery {
    #[serde(rename = "_id", with = "crate::common::mongo_id")]
    pub id: String,
    #[serde(deserialize_with = "crate::common::null_default")]
    pub subscription_id: String,
    #[serde(deserialize_with = "crate::common::null_default")]
    pub owner_user_id: String,
    #[serde(deserialize_with = "crate::common::null_default")]
    pub event_type: String,
    #[serde(deserialize_with = "crate::common::null_default")]
    pub resource_type: String,
    #[serde(deserialize_with = "crate::common::null_default")]
    pub resource_external_id: String,
    #[serde(deserialize_with = "crate::common::null_default")]
    pub payload_json: String,
    #[serde(deserialize_with = "crate::common::null_default")]
    pub status: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub attempt_count: Option<i32>,
    #[serde(deserialize_with = "crate::common::null_default")]
    pub next_attempt_at_iso: String,
    #[serde(deserialize_with = "crate::common::null_default")]
    pub last_error: String,
    #[serde(deserialize_with = "crate::common::null_default")]
    pub created_at_iso: String,
    #[serde(deserialize_with = "crate::common::null_default")]
    pub sent_at_iso: String,
    #[serde(deserialize_with = "crate::common::null_default")]
    pub protocol: String,
    #[serde(deserialize_with = "crate::common::null_default")]
    pub subscription_generation: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub delete_after: Option<mongodb::bson::DateTime>,
}
