use crate::common::bootstrap::Error;
#[derive(Clone, Default, PartialEq, serde::Serialize, serde::Deserialize)]
#[serde(default, rename_all = "camelCase")]
pub struct RoleAttention {
    #[serde(deserialize_with = "crate::common::null_default")]
    pub id: String,
    #[serde(deserialize_with = "crate::common::null_default")]
    pub entity_type: String,
    #[serde(deserialize_with = "crate::common::null_default")]
    pub notification_type: String,
    #[serde(deserialize_with = "crate::common::null_default")]
    pub recipient_user_ids: Vec<String>,
}

pub trait RoleAttentionEvents: Sync {
    fn enqueue_role_attention(
        &self,
        notification: &RoleAttention,
    ) -> impl Future<Output = Result<(), Error>> + Send;
}
