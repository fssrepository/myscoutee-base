use super::chat_stream_publisher::CHAT_STREAM;
use crate::common::redis::Client;
use serde_json::{Value, json};
use std::{
    collections::HashMap,
    sync::{Arc, RwLock},
    time::Duration,
};
use tokio::sync::mpsc;
use uuid::Uuid;

pub(super) type RoomKey = (bool, String);
pub type Queue = mpsc::Sender<Arc<str>>;

#[derive(Clone)]
pub struct Session {
    pub id: String,
    pub user: String,
    pub host: String,
    pub(super) call_minute: i64,
    pub(super) call_count: u32,
    pub(super) room: RoomKey,
    pub(super) send: Queue,
}
impl Session {
    pub fn send(&self, event: Value) {
        let _ = self.send.try_send(event.to_string().into());
    }
}

#[derive(Default)]
pub struct SessionRegistry {
    pub(super) calls: super::chat_call_signaling::Calls,
    pub(super) rooms: RwLock<HashMap<RoomKey, HashMap<String, Session>>>,
}
impl SessionRegistry {
    pub fn start(client: Client) -> Arc<Self> {
        let registry = Arc::new(Self::default());
        registry.check_calls();
        let weak = Arc::downgrade(&registry);
        tokio::spawn(async move {
            let ms = std::env::var("CHAT_STREAM_BLOCK_MS")
                .ok()
                .and_then(|v| v.parse::<i64>().ok())
                .unwrap_or(10000)
                .max(0);
            let mut last = String::from("0-0");
            while weak.strong_count() > 0 {
                let _ = client
                    .read_session_stream(
                        CHAT_STREAM,
                        &mut last,
                        Duration::from_millis(ms as u64),
                        |raw, demo| {
                            if let Some(r) = weak.upgrade() {
                                r.broadcast(raw, demo)
                            }
                        },
                    )
                    .await;
                tokio::time::sleep(Duration::from_secs(1)).await;
            }
        });
        registry
    }
    pub fn register(
        &self,
        demo: bool,
        chat: &str,
        user: &str,
    ) -> (Session, mpsc::Receiver<Arc<str>>) {
        let (send, recv) = mpsc::channel(128);
        let s = Session {
            id: Uuid::new_v4().to_string(),
            user: user.to_owned(),
            host: String::new(),
            call_minute: 0,
            call_count: 0,
            room: (demo, chat.to_owned()),
            send,
        };
        self.rooms
            .write()
            .unwrap()
            .entry(s.room.clone())
            .or_default()
            .insert(s.id.clone(), s.clone());
        (s, recv)
    }
    pub fn unregister(&self, s: &Session) {
        let mut rooms = self.rooms.write().unwrap();
        if let Some(members) = rooms.get_mut(&s.room) {
            members.remove(&s.id);
            if members.is_empty() {
                rooms.remove(&s.room);
            }
        }
        drop(rooms);
        self.disconnect_call(s);
    }
    pub fn connected(&self, demo: bool, chat: &str, user: &str) -> bool {
        self.rooms
            .read()
            .unwrap()
            .get(&(demo, chat.to_owned()))
            .is_some_and(|members| {
                members
                    .values()
                    .any(|s| s.user == user && !s.send.is_closed())
            })
    }

    fn broadcast(&self, raw: &str, demo: bool) {
        let Ok(event) = serde_json::from_str::<Value>(raw) else {
            return;
        };
        let Some(id) = event["chatId"].as_str() else {
            return;
        };
        let rooms = self.rooms.read().unwrap();
        let Some(members) = rooms.get(&(demo, id.to_owned())) else {
            return;
        };
        let mut cache: [Option<Arc<str>>; 2] = [None, None];
        for s in members.values() {
            let mine = event["senderId"] == s.user;
            let data = cache[mine as usize]
                .get_or_insert_with(|| socket_event(&event, mine).to_string().into());
            let _ = s.send.try_send(data.clone());
        }
    }
}

pub fn socket_frame(kind: &str, id: &str) -> Value {
    json!({"type":kind,"chatId":id,"message":null,"typing":null,"read":null,"messageId":null,"clientId":null,"error":null})
}
fn socket_event(e: &Value, mine: bool) -> Value {
    let mut frame = socket_frame(
        e["type"].as_str().unwrap_or_default(),
        e["chatId"].as_str().unwrap_or_default(),
    );
    match e["type"].as_str() {
        Some("typing") => {
            frame["typing"] = json!({"userId":e["senderId"],"userName":e["senderName"],"userInitials":e["senderInitials"],"userGender":e["senderGender"],"typing":e["typing"]})
        }
        Some("read") => {
            frame["read"] = json!({"userId":e["senderId"],"userInitials":e["senderInitials"],"userGender":e["senderGender"],"userImageUrl":e["senderImageUrl"],"messageIds":e["messageIds"],"readAtIso":e["readAtIso"],"unread":e["unread"]})
        }
        _ => {
            let mut m = e.clone();
            if let Some(obj) = m.as_object_mut() {
                for k in [
                    "type",
                    "chatId",
                    "typing",
                    "messageIds",
                    "readAtIso",
                    "unread",
                ] {
                    obj.remove(k);
                }
            }
            m["mine"] = mine.into();
            frame["type"] = "message".into();
            frame["message"] = m;
        }
    }
    frame
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn chat_stream_isolation() {
        let registry = SessionRegistry::default();
        let (_a, mut real) = registry.register(false, "same", "alice");
        let (_b, mut demo) = registry.register(true, "same", "bob");
        assert!(!registry.connected(true, "same", "alice"));
        assert!(!registry.connected(false, "same", "bob"));
        let event = r#"{"chatId":"same","type":"typing","senderId":"sender","typing":true}"#;
        registry.broadcast(event, true);
        assert!(real.try_recv().is_err());
        assert!(demo.try_recv().is_ok());
        registry.broadcast(event, false);
        assert!(real.try_recv().is_ok());
        assert!(demo.try_recv().is_err());
    }
}
