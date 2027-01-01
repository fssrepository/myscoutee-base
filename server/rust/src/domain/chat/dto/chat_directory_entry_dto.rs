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

#[cfg(test)]
mod tests {
    use super::*;
    use crate::domain::chat::SupportCaseRecord;
    use serde_json::json;

    #[test]
    fn directory_snapshots_members_and_only_the_public_support_status() {
        let mut chat = Chat {
            chat_id: "room".into(), member_ids: vec!["one".into()],
            owner_id: "event".into(), owner_user_id: "owner".into(), title: "Help".into(),
            channel_type: "support".into(), support_base_group_id: "base".into(),
            ..Default::default()
        };
        let initial = json!(ChatDirectoryEntryDto::from(&chat));
        assert!(initial.get("supportCase").is_none());
        assert!(initial.get("unread").is_none());
        chat.unread = Some(2);
        chat.support_case = Some(SupportCaseRecord {
            status: "open".into(), updated_at_iso: "internal".into(), ..Default::default()
        });
        let result = ChatDirectoryEntryDto::from(&chat);
        chat.member_ids.clear();
        chat.support_case.as_mut().unwrap().status = "closed".into();
        assert_eq!(json!(result), json!({
            "chatId":"room", "title":"Help", "ownerId":"event", "ownerUserId":"owner",
            "memberIds":["one"], "supportCase":{"status":"open"}, "supportBaseGroupId":"base",
            "channelType":"support", "unread":2,
        }));
    }
}
