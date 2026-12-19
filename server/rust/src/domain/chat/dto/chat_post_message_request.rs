use crate::domain::chat::{ChatMessageAttachmentRecord, ChatMessageReplyRecord};
use serde::Deserialize;

#[derive(Default, Deserialize)]
#[serde(default, rename_all = "camelCase")]
pub struct MessageRequest {
    #[serde(deserialize_with = "crate::common::null_default")]
    pub text: String,
    #[serde(deserialize_with = "crate::common::null_default")]
    pub pinned: bool,
    #[serde(deserialize_with = "crate::common::null_default")]
    pub emoji: String,
    pub reply_to: Option<ChatMessageReplyRecord>,
    pub attachments: Option<Vec<Option<ChatMessageAttachmentRecord>>>,
}
impl MessageRequest {
    pub fn normalize(&mut self) -> Vec<ChatMessageAttachmentRecord> {
        self.text = self.text.trim().to_owned();
        self.emoji = self.emoji.trim().to_owned();
        self.reply_to = self
            .reply_to
            .take()
            .filter(|r| !r.id.trim().is_empty())
            .map(|r| ChatMessageReplyRecord {
                id: r.id.trim().to_owned(),
                sender: r.sender.trim().to_owned(),
                text: r.text.trim().to_owned(),
            });
        let mut out = Vec::new();
        for mut a in self
            .attachments
            .take()
            .unwrap_or_default()
            .into_iter()
            .flatten()
        {
            for value in [
                &mut a.r#type,
                &mut a.id,
                &mut a.title,
                &mut a.url,
                &mut a.preview_url,
                &mut a.asset_type,
                &mut a.owner_user_id,
                &mut a.entity_id,
                &mut a.status,
                &mut a.unavailable_reason,
                &mut a.subtitle,
                &mut a.description,
                &mut a.mime_type,
            ] {
                *value = value.trim().to_owned();
            }
            if a.r#type.is_empty()
                || (a.title.is_empty() && a.url.is_empty() && a.preview_url.is_empty())
            {
                continue;
            }
            if a.id.is_empty() {
                a.id = uuid::Uuid::new_v4().to_string()
            }
            a.lifecycle_revision = None;
            if a.status != "unavailable" {
                a.status = "available".to_owned()
            }
            a.size_bytes = a.size_bytes.map(|n| n.max(0));
            out.push(a);
        }
        out
    }
}
