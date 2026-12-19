use crate::domain::chat::{Chat, ChatSupportStatusDto};
#[derive(Clone, Default, PartialEq, serde::Serialize, serde::Deserialize)]
#[serde(default, rename_all = "camelCase")]
pub struct ChatDirectoryEntryDto {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub unread: Option<i32>,
    #[serde(deserialize_with = "crate::common::null_default")]
    pub title: String,
    #[serde(deserialize_with = "crate::common::null_default")]
    pub chat_id: String,
    #[serde(deserialize_with = "crate::common::null_default")]
    pub owner_id: String,
    #[serde(deserialize_with = "crate::common::null_default")]
    pub owner_user_id: String,
    #[serde(deserialize_with = "crate::common::null_default")]
    pub channel_type: String,
    #[serde(deserialize_with = "crate::common::null_default")]
    pub support_base_group_id: String,
    #[serde(deserialize_with = "crate::common::null_default")]
    pub member_ids: Vec<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub support_case: Option<ChatSupportStatusDto>,
}

impl From<&Chat> for ChatDirectoryEntryDto {
    fn from(c: &Chat) -> Self {
        Self {
            unread: c.unread,
            title: c.title.clone(),
            chat_id: c.chat_id.clone(),
            owner_id: c.owner_id.clone(),
            owner_user_id: c.owner_user_id.clone(),
            channel_type: c.channel_type.clone(),
            support_base_group_id: c.support_base_group_id.clone(),
            member_ids: c.member_ids.clone(),
            support_case: c.support_case.as_ref().map(|s| ChatSupportStatusDto {
                status: s.status.clone(),
            }),
        }
    }
}
