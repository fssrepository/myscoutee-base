use super::{
    chat::Chats,
    chat_web_socket_session_registry::{Session, socket_frame},
};
use crate::{
    common::distinct_ids,
    domain::chat::{
        MessageRequest,
        mapper::{
            chat::{nullable, text},
            chat_message::{gender, message_initials},
        },
        repository::queries,
    },
};
use axum::http::StatusCode;
use serde::Deserialize;
use serde_json::{Value, json};

#[derive(Default, Deserialize)]
#[serde(default, rename_all = "camelCase")]
struct SocketRequest {
    #[serde(flatten)]
    message: MessageRequest,
    r#type: Option<String>,
    message_id: Option<String>,
    client_id: Option<String>,
    message_ids: Option<Vec<String>>,
    typing: Option<bool>,
    call: Option<Value>,
}
impl Chats<'_> {
    pub async fn socket_request(&self, s: &mut Session, data: &str) {
        let id = &s.room.1;
        let Ok(req) = serde_json::from_str::<SocketRequest>(data) else {
            let mut error = socket_frame("error", id);
            error["error"] = "Invalid chat request.".into();
            s.send(error);
            return;
        };
        let action = req
            .r#type
            .as_deref()
            .unwrap_or_default()
            .trim()
            .to_ascii_lowercase();
        if action == "call" {
            let minute = time::OffsetDateTime::now_utc().unix_timestamp() / 60;
            if s.call_minute != minute {
                s.call_minute = minute;
                s.call_count = 0;
            }
            s.call_count = s.call_count.saturating_add(1);
            if s.call_count > 512
                || self
                    .call(s, req.call.unwrap_or(Value::Null))
                    .await
                    .is_none()
            {
                s.send(json!({"type":"call","chatId":id,"kind":"error","error":"Chat call request failed."}));
            }
            return;
        }
        let key = req.message_id.as_deref().unwrap_or_default();
        let client = req.client_id.as_deref().unwrap_or_default();
        let fail = |reason: &str| {
            let mut frame = socket_frame("error", id);
            frame["messageId"] = json!(nullable(key));
            frame["clientId"] = json!(nullable(client));
            frame["error"] = reason.into();
            s.send(frame)
        };
        let action = match action.as_str() {
            "read" | "typing" => {
                let Ok(snap) = self.require(id).await else {
                    fail("Chat not found.");
                    return;
                };
                if action == "read" {
                    let ids = distinct_ids(
                        req.message_ids
                            .as_deref()
                            .unwrap_or_default()
                            .iter()
                            .map(String::as_str),
                    );
                    if ids.is_empty() {
                        return;
                    }
                    let Ok(mut rows) = queries::messages(self.db, id, &ids).await else {
                        fail("Unable to store chat update.");
                        return;
                    };
                    if self.mark_read(&snap, &mut rows, "", false).await.is_err() {
                        fail("Unable to store chat update.");
                    }
                } else {
                    let u = &snap.actor;
                    let name = nullable(text(u, "name")).unwrap_or(&s.user);
                    self.publish_activity(&snap.records, json!({"type":"typing","chatId":id,"senderId":s.user,"senderName":name,"senderInitials":nullable(text(u,"initials")).map(str::to_owned).unwrap_or_else(||message_initials(name)),"senderGender":gender(text(u,"gender")),"typing":req.typing.unwrap_or(false)})).await;
                }
                return;
            }
            "message" | "" => {
                if req.message.text.trim().is_empty()
                    && req.message.attachments.as_ref().is_none_or(Vec::is_empty)
                {
                    return;
                }
                "send"
            }
            "edit" | "delete" | "pin" | "reaction" | "attachments" => action.as_str(),
            _ => return,
        };
        match self
            .write_message(id, key, action, &s.user, client, req.message)
            .await
        {
            Ok(m) => {
                let mut frame = socket_frame("ack", id);
                frame["messageId"] = m["id"].clone();
                frame["clientId"] = m["clientId"].clone();
                frame["message"] = m;
                s.send(frame)
            }
            Err(e) => fail(match e {
                StatusCode::FORBIDDEN => {
                    "Authenticated user is not allowed to change messages in this chat."
                }
                StatusCode::NOT_FOUND => "Message not found.",
                StatusCode::BAD_REQUEST => "Invalid chat request.",
                _ => "Unable to store chat update.",
            }),
        }
    }
}
