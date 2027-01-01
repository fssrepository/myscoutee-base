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
                text: r.text.trim().to_owned(),
                ..Default::default()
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

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn only_displayable_attachments_keep_normalized_client_fields() {
        let mut request: MessageRequest = serde_json::from_value(json!({
            "text":" hello ", "emoji":" yes ",
            "replyTo":{"id":" m ","text":" excerpt ","senderId":"fake","subjectUserId":"fake"},
            "attachments":[
                null, {"title":"No type"}, {"type":"image","entityId":"file","url":" "},
                {"type":" IMAGE ","entityId":" file ","title":" Photo ","sizeBytes":-5,"lifecycleRevision":9},
                {"type":"image","id":" thumb ","previewUrl":" link ","status":" unavailable "},
                {"type":"event","url":" event ","sizeBytes":2}
            ]
        })).unwrap();
        let items = request.normalize();
        assert_eq!(request.text, "hello");
        assert_eq!(request.emoji, "yes");
        let reply = request.reply_to.as_ref().unwrap();
        assert_eq!(reply.id, "m");
        assert_eq!(reply.text, "excerpt");
        assert!(reply.sender_id.is_empty() && reply.subject_user_id.is_empty());
        assert_eq!(items.len(), 3);
        assert!(uuid::Uuid::parse_str(&items[0].id).is_ok());
        assert_eq!(items[0].title, "Photo");
        assert_eq!(items[0].entity_id, "file");
        assert_eq!(items[0].status, "available");
        assert_eq!(items[0].size_bytes, Some(0));
        assert_eq!(items[0].lifecycle_revision, None);
        assert_eq!(items[1].id, "thumb");
        assert_eq!(items[1].preview_url, "link");
        assert_eq!(items[1].status, "unavailable");
        assert_eq!(items[1].size_bytes, None);
        assert_eq!(items[2].url, "event");
        assert_eq!(items[2].size_bytes, Some(2));

        request.reply_to.as_mut().unwrap().id = " ".into();
        assert!(request.normalize().is_empty());
        assert!(request.reply_to.is_none());
    }
}
