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
    pub(crate) async fn can_deliver_frame(&self, id: &str, payload: &str) -> bool {
        let restricted = id.starts_with("c-case-") && self.presentation.restrict.is_some();
        if restricted || payload.contains(r#""type":"call""#) {
            return self.require(id).await.is_ok();
        }
        true
    }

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

#[cfg(test)]
mod tests {
    use super::*;
    use super::super::test_support::chats;
    use crate::{common::redis::Client, mongo_test::{Mongo, cursor}, redis_test::recording};
    use mongodb::bson::{Document, doc};

    fn room() -> Document {
        cursor("chats", vec![doc! {"id":"room", "ownerUserId":"v", "channelType":"contact"}])
    }

    fn failure() -> Document {
        doc! {"ok":0, "code":2, "errmsg":"offline"}
    }

    #[tokio::test]
    async fn sensitive_frames_recheck_access_before_delivery() {
        let redis = Client::new("127.0.0.1:0").unwrap();
        let profile = doc! {"userId":"v"};
        let mongo = Mongo::new(vec![room(), cursor("chats", vec![]), failure(), room()]).await;
        let mut service = chats(&mongo, &profile, &redis);
        let call = r#"{"type":"call"}"#;
        assert!(service.can_deliver_frame("room", "{}").await);
        assert!(service.can_deliver_frame("c-case-1", "{}").await);
        assert!(service.can_deliver_frame("room", call).await);
        assert!(!service.can_deliver_frame("room", call).await);
        assert!(!service.can_deliver_frame("room", call).await);
        service.presentation.restrict = Some(|_, _, _| Box::pin(async { Ok(false) }));
        assert!(!service.can_deliver_frame("c-case-1", "{}").await);
        assert_eq!(mongo.commands().len(), 4);
    }

    #[tokio::test]
    async fn malformed_requests_and_failed_edits_keep_their_own_identifiers() {
        let redis = Client::new("127.0.0.1:0").unwrap();
        let profile = doc! {"userId":"v"};
        let message = doc! {"id":"m","chatId":"room","senderAvatar":{"id":"v"},"text":"hello","clientId":"saved"};
        let mut replies = vec![cursor("chats", vec![]), failure()];
        for rows in [vec![], vec![message]] {
            replies.extend([
                room(),
                cursor("accessPolicyDefinitions", vec![doc! {"permission":"chat.message.edit","resourceType":"chat","required":["actorMatchesSubject"]}]),
                cursor("accessGrants", vec![]),
                cursor("chatMessages", rows),
            ]);
        }
        replies.push(cursor("users", vec![profile.clone()]));
        let mongo = Mongo::new(replies).await;
        let service = chats(&mongo, &profile, &redis);
        let (mut session, mut frames) = service.sessions.register(false, "room", "v");
        for raw in ["{}", r#"{"type":"message","attachments":[]}"#, r#"{"type":"unknown"}"#] {
            service.socket_request(&mut session, raw).await;
            assert!(frames.try_recv().is_err());
        }
        service.socket_request(&mut session, "{").await;
        let next = |payload: std::sync::Arc<str>| serde_json::from_str::<Value>(&payload).unwrap();
        assert_eq!(next(frames.try_recv().unwrap())["error"], "Invalid chat request.");
        let malformed = json!({"attachments":[null], "clientId":"invalid"});
        service.socket_request(&mut session, &malformed.to_string()).await;
        let error = next(frames.try_recv().unwrap());
        assert_eq!(error["error"], "Invalid chat request.");
        assert_eq!(error["clientId"], "invalid");
        for (action, text, reason) in [
            ("edit", "", "Invalid chat request."),
            ("message", "send", "Authenticated user is not allowed to change messages in this chat."),
            ("edit", "hello", "Unable to store chat update."),
            ("edit", "hello", "Message not found."),
        ] {
            let raw = json!({"type":action,"text":text,"messageId":"m","clientId":"request"});
            service.socket_request(&mut session, &raw.to_string()).await;
            let response = next(frames.try_recv().unwrap());
            assert_eq!(response["error"], reason);
            assert_eq!(response["messageId"], "m");
            assert_eq!(response["clientId"], "request");
        }
        let edit = json!({"type":" EDIT ","text":"hello","messageId":"m","clientId":"request"});
        service.socket_request(&mut session, &edit.to_string()).await;
        let ack = next(frames.try_recv().unwrap());
        assert_eq!(ack["type"], "ack");
        assert_eq!(ack["messageId"], "m");
        assert_eq!(ack["clientId"], "saved");
        assert_eq!(ack["message"]["text"], "hello");
        service.sessions.unregister(&session);
        assert_eq!(mongo.commands().len(), 11);
    }

    #[tokio::test]
    async fn read_receipts_recheck_room_and_deduplicate_the_requested_messages() {
        let redis = Client::new("127.0.0.1:0").unwrap();
        let profile = doc! {"userId":"v"};
        let mongo = Mongo::new(vec![
            cursor("chats", vec![]), room(), room(), failure(), room(),
            cursor("chatMessages", vec![doc! {"id":"m","chatId":"room"}]), failure(),
            room(), cursor("chatMessages", vec![])
        ]).await;
        let service = chats(&mongo, &profile, &redis);
        let (mut session, mut frames) = service.sessions.register(false, "room", "v");
        let read = r#"{"type":"read","messageIds":[" m ","","m"]}"#;
        for (raw, expected) in [
            (read, "Chat not found."), (r#"{"type":"read"}"#, ""),
            (read, "Unable to store chat update."), (read, "Unable to store chat update."), (read, ""),
        ] {
            service.socket_request(&mut session, raw).await;
            if expected.is_empty() {
                assert!(frames.try_recv().is_err());
            } else {
                let frame: Value = serde_json::from_str(&frames.try_recv().unwrap()).unwrap();
                assert_eq!(frame["error"], expected);
            }
        }
        let commands = mongo.commands();
        assert_eq!(commands[3].get_document("filter").unwrap().get_document("id").unwrap(), &doc! {"$in":["m"]});
        service.sessions.unregister(&session);
    }

    #[tokio::test]
    async fn typing_and_call_configuration_use_the_current_session() {
        let (redis, recorder) = recording(vec!["+1-0\r\n", ":0\r\n"]).await;
        let profile = doc! {"userId":"v"};
        let mongo = Mongo::new(vec![room(), room()]).await;
        let service = chats(&mongo, &profile, &redis);
        let (mut session, mut frames) = service.sessions.register(false, "room", "v");
        session.host = "local.test".into();
        service.socket_request(&mut session, r#"{"type":"typing","typing":true}"#).await;
        let commands = tokio::time::timeout(std::time::Duration::from_secs(2), recorder).await.unwrap().unwrap();
        assert!(commands[0].iter().any(|arg| arg.contains(r#""senderName":"v""#) && arg.contains(r#""typing":true"#)));
        let config = r#"{"type":"call","call":{"action":"configuration"}}"#;
        service.socket_request(&mut session, config).await;
        let frame: Value = serde_json::from_str(&frames.try_recv().unwrap()).unwrap();
        assert_eq!(frame["kind"], "configuration");
        service.socket_request(&mut session, r#"{"type":"call"}"#).await;
        assert!(frames.try_recv().unwrap().contains("failed"));
        session.call_count = 512;
        service.socket_request(&mut session, config).await;
        assert!(frames.try_recv().unwrap().contains("failed"));
        service.sessions.unregister(&session);
        assert_eq!(mongo.commands().len(), 2);
    }
}
