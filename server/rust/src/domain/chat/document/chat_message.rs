#[derive(Clone, Default, PartialEq, serde::Serialize, serde::Deserialize)]
#[serde(default, rename_all = "camelCase")]
pub struct ChatAvatarRecord {
    #[serde(deserialize_with = "crate::common::null_default")]
    pub id: String,
    #[serde(deserialize_with = "crate::common::null_default")]
    pub initials: String,
    #[serde(deserialize_with = "crate::common::null_default")]
    pub gender: String,
}

#[derive(Clone, Default, PartialEq, serde::Serialize, serde::Deserialize)]
#[serde(default, rename_all = "camelCase")]
pub struct TextVersion {
    pub text: String,
    #[serde(deserialize_with = "crate::common::null_default")]
    pub edited_at_iso: String,
}

impl ChatMessage {
    pub const COLLECTION: &'static str = "chatMessages";
}
#[derive(Clone, Default, PartialEq, serde::Serialize, serde::Deserialize)]
#[serde(default, rename_all = "camelCase")]
pub struct ChatMessage {
    #[serde(rename = "_id")]
    pub mongo_id: String,
    #[serde(deserialize_with = "crate::common::null_default")]
    pub chat_id: String,
    #[serde(deserialize_with = "crate::common::null_default")]
    pub id: String,
    #[serde(deserialize_with = "crate::common::null_default")]
    pub client_id: String,
    #[serde(deserialize_with = "crate::common::null_default")]
    pub sender: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub sender_avatar: Option<ChatAvatarRecord>,
    #[serde(deserialize_with = "crate::common::null_default", skip_serializing_if = "String::is_empty")]
    pub subject_user_id: String,
    #[serde(deserialize_with = "crate::common::null_default")]
    pub text: String,
    #[serde(deserialize_with = "crate::common::null_default")]
    pub time: String,
    #[serde(deserialize_with = "crate::common::null_default")]
    pub sent_at_iso: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub mine: Option<bool>,
    #[serde(deserialize_with = "crate::common::null_default")]
    pub read_by: Vec<ChatReadAvatarRecord>,
    #[serde(deserialize_with = "crate::common::null_default")]
    pub deleted_at_iso: String,
    #[serde(deserialize_with = "crate::common::null_default")]
    pub deleted_by_user_id: String,
    #[serde(deserialize_with = "crate::common::null_default")]
    pub deleted_by_name: String,
    #[serde(deserialize_with = "crate::common::null_default")]
    pub edited_at_iso: String,
    #[serde(deserialize_with = "crate::common::null_default", skip_serializing_if = "Vec::is_empty")]
    pub previous_text: Vec<TextVersion>,
    #[serde(deserialize_with = "crate::common::null_default")]
    pub pinned_at_iso: String,
    #[serde(deserialize_with = "crate::common::null_default")]
    pub pinned_by_user_id: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub reply_to: Option<ChatMessageReplyRecord>,
    #[serde(deserialize_with = "crate::common::null_default")]
    pub reactions: Vec<ChatMessageReactionRecord>,
    #[serde(deserialize_with = "crate::common::null_default")]
    pub attachments: Vec<ChatMessageAttachmentRecord>,
    #[serde(deserialize_with = "crate::common::null_default")]
    pub message_sender_user_ids: Vec<String>,
    #[serde(deserialize_with = "crate::common::null_default")]
    pub message_read_by_user_ids: Vec<String>,
    #[serde(deserialize_with = "crate::common::null_default")]
    pub message_reaction_user_ids: Vec<String>,
    #[serde(deserialize_with = "crate::common::null_default")]
    pub message_attachment_keys: Vec<String>,
    #[serde(deserialize_with = "crate::common::null_default")]
    pub poll_voter_user_ids: Vec<String>,
}

#[derive(Clone, Default, PartialEq, serde::Serialize, serde::Deserialize)]
#[serde(default, rename_all = "camelCase")]
pub struct ChatMessageAttachmentRecord {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub lifecycle_revision: Option<i64>,
    #[serde(deserialize_with = "crate::common::null_default")]
    pub id: String,
    #[serde(deserialize_with = "crate::common::null_default")]
    pub r#type: String,
    #[serde(deserialize_with = "crate::common::null_default")]
    pub title: String,
    #[serde(deserialize_with = "crate::common::null_default")]
    pub entity_id: String,
    #[serde(deserialize_with = "crate::common::null_default")]
    pub asset_type: String,
    #[serde(deserialize_with = "crate::common::null_default")]
    pub owner_user_id: String,
    #[serde(deserialize_with = "crate::common::null_default")]
    pub status: String,
    #[serde(deserialize_with = "crate::common::null_default")]
    pub unavailable_reason: String,
    #[serde(deserialize_with = "crate::common::null_default")]
    pub subtitle: String,
    #[serde(deserialize_with = "crate::common::null_default")]
    pub description: String,
    #[serde(deserialize_with = "crate::common::null_default")]
    pub url: String,
    #[serde(deserialize_with = "crate::common::null_default")]
    pub preview_url: String,
    #[serde(deserialize_with = "crate::common::null_default")]
    pub mime_type: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub size_bytes: Option<i64>,
}

#[derive(Clone, Default, PartialEq, serde::Serialize, serde::Deserialize)]
#[serde(default, rename_all = "camelCase")]
pub struct ChatMessageReactionRecord {
    #[serde(deserialize_with = "crate::common::null_default")]
    pub emoji: String,
    #[serde(deserialize_with = "crate::common::null_default")]
    pub user_id: String,
    #[serde(deserialize_with = "crate::common::null_default")]
    pub user_name: String,
    #[serde(deserialize_with = "crate::common::null_default")]
    pub user_initials: String,
    #[serde(deserialize_with = "crate::common::null_default")]
    pub user_gender: String,
    #[serde(deserialize_with = "crate::common::null_default")]
    pub reacted_at_iso: String,
}

#[derive(Clone, Default, PartialEq, serde::Serialize, serde::Deserialize)]
#[serde(default, rename_all = "camelCase")]
pub struct ChatMessageReplyRecord {
    #[serde(deserialize_with = "crate::common::null_default", skip_serializing_if = "String::is_empty")]
    pub sender_id: String,
    #[serde(deserialize_with = "crate::common::null_default", skip_serializing_if = "String::is_empty")]
    pub subject_user_id: String,
    #[serde(deserialize_with = "crate::common::null_default")]
    pub id: String,
    #[serde(deserialize_with = "crate::common::null_default")]
    pub sender: String,
    #[serde(deserialize_with = "crate::common::null_default")]
    pub text: String,
}

#[derive(Clone, Default, PartialEq, serde::Serialize, serde::Deserialize)]
#[serde(default, rename_all = "camelCase")]
pub struct ChatReadAvatarRecord {
    #[serde(deserialize_with = "crate::common::null_default")]
    pub id: String,
    #[serde(deserialize_with = "crate::common::null_default")]
    pub initials: String,
    #[serde(deserialize_with = "crate::common::null_default")]
    pub gender: String,
}

use crate::common::distinct_ids;
use serde_json::Value;
pub fn message_id(chat: &str, id: &str) -> String {
    let message = match id.trim() {
        "" => uuid::Uuid::new_v4().to_string(),
        s => s.into(),
    };
    format!("chat-message:{}:{message}", chat.trim())
}
pub fn attachment_key(kind: &str, id: &str) -> String {
    if kind.trim().is_empty() || id.trim().is_empty() {
        return String::new();
    }
    format!("{}:{}", kind.trim().to_lowercase(), id.trim())
}
impl ChatMessage {
    pub fn refresh_message_search_fields(&mut self) {
        self.message_sender_user_ids =
            distinct_ids(self.sender_avatar.iter().map(|a| a.id.as_str()));
        self.message_read_by_user_ids = distinct_ids(self.read_by.iter().map(|a| a.id.as_str()));
        self.message_reaction_user_ids =
            distinct_ids(self.reactions.iter().map(|a| a.user_id.as_str()));
        let mut keys = vec![];
        let mut voters = vec![];
        for item in &self.attachments {
            keys.push(attachment_key(&item.r#type, &item.entity_id));
            if !item.r#type.trim().eq_ignore_ascii_case("poll") {
                continue;
            }
            let Ok(poll) = serde_json::from_str::<Value>(&item.description) else {
                continue;
            };
            for option in poll["options"].as_array().into_iter().flatten() {
                for vote in option["votes"].as_array().into_iter().flatten() {
                    match &vote["userId"] {
                        Value::Null => {}
                        Value::String(s) => voters.push(s.clone()),
                        other => voters.push(other.to_string()),
                    }
                }
            }
        }
        self.message_attachment_keys = distinct_ids(keys.iter().map(String::as_str));
        self.poll_voter_user_ids = distinct_ids(voters.iter().map(String::as_str));
    }
}
