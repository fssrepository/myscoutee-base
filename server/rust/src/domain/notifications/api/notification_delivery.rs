use crate::common::bootstrap::Error;
#[derive(Clone, Default, PartialEq, serde::Serialize, serde::Deserialize)]
#[serde(default, rename_all = "camelCase")]
pub struct NotificationIntent {
    #[serde(deserialize_with = "crate::common::null_default")]
    pub r#type: String,
    #[serde(deserialize_with = "crate::common::null_default")]
    pub entity_type: String,
    #[serde(deserialize_with = "crate::common::null_default")]
    pub entity_id: String,
    #[serde(deserialize_with = "crate::common::null_default")]
    pub recipient_scope: String,
    #[serde(deserialize_with = "crate::common::null_default")]
    pub recipient_user_ids: Vec<String>,
    #[serde(deserialize_with = "crate::common::null_default")]
    pub title: String,
    #[serde(deserialize_with = "crate::common::null_default")]
    pub body: String,
    #[serde(deserialize_with = "crate::common::null_default")]
    pub click_url: String,
    #[serde(deserialize_with = "crate::common::null_default")]
    pub icon_url: String,
    #[serde(deserialize_with = "crate::common::null_default")]
    pub badge_url: String,
    #[serde(deserialize_with = "crate::common::null_default")]
    pub tag: String,
    #[serde(deserialize_with = "crate::common::null_default")]
    pub payload: std::collections::BTreeMap<String, String>,
    #[serde(deserialize_with = "crate::common::null_default")]
    pub created_user: String,
}

pub struct Receipt {
    pub id: String,
    pub sync_key: String,
}
pub trait NotificationDelivery: Sync {
    fn enqueue(
        &self,
        intent: &NotificationIntent,
    ) -> impl Future<Output = Result<Option<Receipt>, Error>> + Send;
    fn enqueue_once(
        &self,
        operation_id: &str,
        intent: &NotificationIntent,
    ) -> impl Future<Output = Result<Option<Receipt>, Error>> + Send;
}
