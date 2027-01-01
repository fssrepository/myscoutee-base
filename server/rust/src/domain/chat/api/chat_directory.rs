use crate::common::bootstrap::Error;
use crate::domain::chat::{ChatMessage, SupportCaseRecord};
impl Chat {
    pub const COLLECTION: &'static str = "chats";
}
#[derive(Clone, Default, PartialEq, serde::Serialize, serde::Deserialize)]
#[serde(default, rename_all = "camelCase")]
pub struct Chat {
    #[serde(rename = "_id")]
    pub mongo_id: String,
    #[serde(rename = "id", deserialize_with = "crate::common::null_default")]
    pub chat_id: String,
    #[serde(deserialize_with = "crate::common::null_default")]
    pub owner_user_id: String,
    #[serde(deserialize_with = "crate::common::null_default", skip_serializing_if = "String::is_empty")]
    pub archived_at_iso: String,
    #[serde(deserialize_with = "crate::common::null_default")]
    pub support_base_group_id: String,
    #[serde(deserialize_with = "crate::common::null_default")]
    pub avatar: String,
    #[serde(deserialize_with = "crate::common::null_default")]
    pub title: String,
    #[serde(deserialize_with = "crate::common::null_default")]
    pub last_message: String,
    #[serde(deserialize_with = "crate::common::null_default", skip_serializing_if = "String::is_empty")]
    pub last_subject_user_id: String,
    #[serde(deserialize_with = "crate::common::null_default")]
    pub last_sender_id: String,
    #[serde(deserialize_with = "crate::common::null_default")]
    pub member_ids: Vec<String>,
    #[serde(deserialize_with = "crate::common::null_default")]
    pub contact_group: bool,
    #[serde(deserialize_with = "crate::common::null_default")]
    pub invited_by_user_id: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub unread: Option<i32>,
    #[serde(deserialize_with = "crate::common::null_default")]
    pub date_iso: String,
    #[serde(deserialize_with = "crate::common::null_default")]
    pub context_start_at_iso: String,
    #[serde(deserialize_with = "crate::common::null_default")]
    pub context_end_at_iso: String,
    #[serde(deserialize_with = "crate::common::null_default")]
    pub channel_type: String,
    #[serde(deserialize_with = "crate::common::null_default")]
    pub owner_id: String,
    #[serde(deserialize_with = "crate::common::null_default")]
    pub event_id: String,
    #[serde(deserialize_with = "crate::common::null_default")]
    pub owner_status: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub revision: Option<i64>,
    #[serde(deserialize_with = "crate::common::null_default")]
    pub sub_event_id: String,
    #[serde(deserialize_with = "crate::common::null_default")]
    pub case_offer_id: String,
    #[serde(deserialize_with = "crate::common::null_default")]
    pub group_id: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub distance_km: Option<f64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub distance_meters_exact: Option<i32>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub support_case: Option<SupportCaseRecord>,
    #[serde(skip)]
    pub messages: Vec<ChatMessage>,
}

pub trait ChatDirectory: Sync {
    fn unread_version(&self, owner: &str) -> impl Future<Output = Result<String, Error>> + Send;
    fn find_by_owner_user_id_and_chat_id(
        &self,
        owner_id: &str,
        chat_id: &str,
    ) -> impl Future<Output = Result<Option<Chat>, Error>> + Send;
    fn find_by_chat_id(
        &self,
        chat_id: &str,
    ) -> impl Future<Output = Result<Vec<Chat>, Error>> + Send;
    fn support_case_counts(
        &self,
        base_group_id: &str,
    ) -> impl Future<Output = Result<std::collections::BTreeMap<String, i32>, Error>> + Send;
}
