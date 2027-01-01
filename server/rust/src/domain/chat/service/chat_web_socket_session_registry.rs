use super::chat_stream_publisher::CHAT_STREAM;
use crate::common::redis::Client;
use serde_json::{Value, json};
use std::{
    collections::HashMap,
    sync::{Arc, OnceLock, RwLock, Weak},
    time::Duration,
};
use tokio::sync::{Notify, mpsc};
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
    pub(crate) overloaded: Arc<Notify>,
}
impl Session {
    pub fn send(&self, event: Value) {
        self.queue(event.to_string().into());
    }

    fn queue(&self, frame: Arc<str>) {
        // A dropped event leaves this client out of sync. Reconnect only this socket.
        if let Err(mpsc::error::TrySendError::Full(_)) = self.send.try_send(frame) {
            self.overloaded.notify_one();
        }
    }
}

#[derive(Default)]
pub struct SessionRegistry {
    reader: OnceLock<tokio::task::JoinHandle<()>>,
    pub(super) calls: super::chat_call_signaling::Calls,
    pub(super) rooms: RwLock<HashMap<RoomKey, HashMap<String, Session>>>,
}
impl Drop for SessionRegistry {
    fn drop(&mut self) {
        // A healthy Redis connection can stay inside XREAD indefinitely.
        if let Some(reader) = self.reader.get() {
            reader.abort();
        }
    }
}

impl SessionRegistry {
    pub fn start(client: Client) -> Arc<Self> {
        let registry = Arc::new(Self::default());
        registry.check_calls(crate::common::bootstrap::env_or("CHAT_CALL_STUN_HEALTH_HOST", "stun"), 3478);
        registry.listen(client);
        registry
    }

    fn listen(self: &Arc<Self>, client: Client) {
        let weak = Arc::downgrade(self);
        self.reader.get_or_init(|| tokio::spawn(async move {
            let ms = crate::common::bootstrap::env_or("CHAT_STREAM_BLOCK_MS", "10000")
                .parse::<i64>()
                .unwrap_or(10000)
                .max(0);
            let mut last = String::from("0-0");
            loop {
                let _ = client
                    .read_session_stream(
                        CHAT_STREAM,
                        &mut last,
                        Duration::from_millis(ms as u64),
                        |raw, demo| Self::deliver(&weak, raw, demo),
                    )
                    .await;
                tokio::time::sleep(Duration::from_secs(1)).await;
            }
        }));
    }

    fn deliver(weak: &Weak<Self>, raw: &str, demo: bool) {
        if let Some(registry) = weak.upgrade() {
            registry.broadcast(raw, demo);
        }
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
            overloaded: Arc::default(),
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
        let recipients = event["recipientIds"].as_object();
        let views = event["viewerMessages"].as_object();
        for s in members.values() {
            if recipients.is_some_and(|ids| ids.get(&s.user).and_then(Value::as_bool) != Some(true)) {
                continue;
            }
            if let Some(view) = views.and_then(|messages| messages.get(&s.user)) {
                let mut frame = socket_frame("message", id);
                frame["message"] = view.clone();
                s.send(frame);
                continue;
            }
            let mine = event["senderId"] == s.user;
            let data = cache[mine as usize]
                .get_or_insert_with(|| socket_event(&event, mine).to_string().into());
            s.queue(data.clone());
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
            let mut message = e.as_object().cloned().unwrap_or_default();
            for key in [
                "type",
                "chatId",
                "viewerMessages",
                "recipientIds",
                "typing",
                "messageIds",
                "readAtIso",
                "unread",
            ] {
                message.remove(key);
            }
            message.insert("mine".into(), mine.into());
            frame["type"] = "message".into();
            frame["message"] = Value::Object(message);
        }
    }
    frame
}

#[cfg(test)]
mod tests {
    use super::*;
    #[tokio::test]
    async fn full_queues_disconnect_only_the_slow_session() {
        let registry = SessionRegistry::default();
        let (slow, mut backlog) = registry.register(false, "room", "v");
        let (fast, mut live) = registry.register(false, "room", "v");
        for _ in 0..backlog.max_capacity() {
            slow.send(json!({"type":"ack"}));
        }
        let pending = |session: &Session| futures_util::FutureExt::now_or_never(session.overloaded.notified());
        assert_eq!(pending(&slow), None);
        registry.broadcast(r#"{"type":"typing","chatId":"room","senderId":"peer"}"#, false);
        assert_eq!(pending(&slow), Some(()));
        assert_eq!(backlog.len(), backlog.max_capacity());
        assert_eq!(pending(&fast), None);
        assert_eq!(serde_json::from_str::<Value>(&live.try_recv().unwrap()).unwrap()["type"], "typing");
        slow.send(json!({"type":"error"}));
        assert_eq!(pending(&slow), Some(()));
        backlog.close();
        slow.send(json!({}));
        assert_eq!(pending(&slow), None);
        registry.unregister(&slow);
        assert!(registry.connected(false, "room", "v"));
    }

    #[tokio::test]
    async fn shutdown_before_the_first_poll_does_not_open_a_connection() {
        let mock = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let client = Client::new(&mock.local_addr().unwrap().to_string()).unwrap();
        let registry = SessionRegistry::start(client);
        let weak = Arc::downgrade(&registry);
        let reader = registry.reader.get().unwrap().abort_handle();
        drop(registry);
        SessionRegistry::deliver(&weak, r#"{"type":"message","chatId":"room"}"#, false);
        tokio::task::yield_now().await;
        assert!(reader.is_finished());
        assert!(tokio::time::timeout(Duration::from_millis(10), mock.accept()).await.is_err());
    }

    #[tokio::test]
    async fn reader_advances_over_untagged_events_and_stops_with_its_registry() {
        let batch = concat!(
            "*1\r\n*2\r\n+activities:chat:messages\r\n*4\r\n",
            "*2\r\n+1-0\r\n*2\r\n+payload\r\n+{\"chatId\":\"room\",\"text\":\"legacy\"}\r\n",
            "*2\r\n+2-0\r\n*4\r\n+demo\r\n+unknown\r\n+payload\r\n+{\"chatId\":\"room\",\"text\":\"unknown\"}\r\n",
            "*2\r\n+3-0\r\n*4\r\n+demo\r\n+true\r\n+payload\r\n+{\"chatId\":\"room\",\"text\":\"demo\"}\r\n",
            "*2\r\n+4-0\r\n*4\r\n+demo\r\n+false\r\n+payload\r\n+{\"chatId\":\"room\",\"text\":\"real\"}\r\n"
        );
        let (redis, commands) = crate::redis_test::recording(vec![batch, "-ERR unavailable\r\n"]).await;
        let registry = Arc::new(SessionRegistry::default());
        let (_, mut real) = registry.register(false, "room", "user");
        let (_, mut demo) = registry.register(true, "room", "user");
        registry.listen(redis);
        let reader = registry.reader.get().unwrap().abort_handle();
        let log = tokio::time::timeout(Duration::from_secs(2), commands).await.unwrap().unwrap();
        for (command, offset) in log.iter().zip(["0-0", "4-0"]) {
            assert_eq!(command[0], "XREAD");
            assert_eq!(command.last().unwrap(), offset);
        }
        for (queue, text) in [(&mut real, "real"), (&mut demo, "demo")] {
            let frame = serde_json::from_str::<Value>(&queue.try_recv().unwrap()).unwrap();
            assert_eq!(frame["message"]["text"], text);
            assert!(queue.try_recv().is_err());
        }
        assert_eq!(log.len(), 2);
        tokio::task::yield_now().await;
        assert!(!reader.is_finished());
        drop(registry);
        tokio::time::timeout(Duration::from_secs(1), async {
            while !reader.is_finished() {
                tokio::task::yield_now().await;
            }
        }).await.unwrap();
    }

    #[test]
    fn disconnect_only_removes_the_matching_session() {
        let registry = SessionRegistry::default();
        let (a, first) = registry.register(false, "room", "user");
        let (b, second) = registry.register(false, "room", "user");
        assert!(registry.connected(false, "room", "user"));
        drop(first);
        assert!(registry.connected(false, "room", "user"));
        registry.unregister(&b);
        assert!(!registry.connected(false, "room", "user"));
        registry.unregister(&a);
        registry.unregister(&a);
        assert!(registry.rooms.read().unwrap().is_empty());
        drop(second);
    }

    #[test]
    fn viewer_messages_are_isolated_from_shared_frames() {
        let registry = SessionRegistry::default();
        let (_, mut restricted) = registry.register(false, "room", "a");
        let (_, mut other) = registry.register(false, "room", "b");
        let (_, mut sender) = registry.register(false, "room", "s");
        let (_, mut excluded) = registry.register(false, "room", "c");
        let masked = json!({"senderHidden":true,"text":"masked","mine":false});
        let event = json!({
            "chatId":"room","type":"message","senderId":"s","senderName":"Alex","text":"shared",
            "viewerMessages":{"a":masked},"recipientIds":{"a":true,"b":true,"s":true,"c":false}
        });
        registry.broadcast(&event.to_string(), false);
        assert!(excluded.try_recv().is_err());
        let parse = |raw: Arc<str>| serde_json::from_str::<Value>(&raw).unwrap();
        assert_eq!(parse(restricted.try_recv().unwrap())["message"], masked);
        for (frame, mine) in [(other.try_recv().unwrap(), false), (sender.try_recv().unwrap(), true)] {
            assert_eq!(parse(frame)["message"], json!({"senderId":"s","senderName":"Alex","text":"shared","mine":mine}));
        }
        let receipt = json!({"type":"read","chatId":"room","senderId":"s","recipientIds":{"b":true},"messageIds":["m"]});
        registry.broadcast(&receipt.to_string(), false);
        assert!(restricted.try_recv().is_err());
        assert_eq!(parse(other.try_recv().unwrap())["read"]["messageIds"], json!(["m"]));
    }

    #[test]
    fn chat_stream_isolation() {
        let registry = SessionRegistry::default();
        let (_a, mut real) = registry.register(false, "same", "alice");
        let (_b, mut demo) = registry.register(true, "same", "bob");
        assert!(!registry.connected(true, "same", "alice"));
        assert!(!registry.connected(false, "same", "bob"));
        let event = r#"{"chatId":"same","type":"typing","senderId":"sender","typing":true}"#;
        for bad in ["{", "null", "{}", r#"{"chatId":["same"]}"#, r#"{"chatId":"other"}"#] {
            registry.broadcast(bad, true);
            registry.broadcast(bad, false);
        }
        assert!(demo.try_recv().is_err());
        registry.broadcast(event, true);
        assert!(real.try_recv().is_err());
        assert!(demo.try_recv().is_ok());
        registry.broadcast(event, false);
        assert!(real.try_recv().is_ok());
        assert!(demo.try_recv().is_err());
    }
}
