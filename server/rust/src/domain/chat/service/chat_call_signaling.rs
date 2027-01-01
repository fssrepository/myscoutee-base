use super::{
    chat::{Chats, admin},
    chat_web_socket_session_registry::{RoomKey, Session, SessionRegistry},
};
use regex::Regex;
use ring::rand::{SecureRandom, SystemRandom};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use std::{
    collections::{HashMap, HashSet},
    sync::{
        Arc, LazyLock, Mutex,
        atomic::{AtomicBool, Ordering},
    },
    time::Duration,
};
use tokio::{net::UdpSocket, time::timeout};
use uuid::Uuid;

#[derive(Default, Deserialize)]
#[serde(default, rename_all = "camelCase")]
struct Request {
    action: String,
    call_id: String,
    target_session_id: Option<String>,
    bundle: Option<String>,
    data: Option<String>,
    video: Option<bool>,
    node_id: Option<String>,
    client_id: Option<String>,
    epoch: Option<i64>,
    muted: Option<bool>,
}
#[derive(Clone, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
struct Participant {
    session_id: String,
    user_id: String,
    bundle: String,
    client_id: String,
    video: bool,
    moderator: bool,
    muted_by_admin: bool,
}
struct Room {
    id: String,
    node: String,
    video: bool,
    epoch: i64,
    participants: Vec<Participant>,
    muted: HashSet<String>,
}
#[derive(Default)]
pub(super) struct Calls {
    rooms: Mutex<HashMap<RoomKey, Room>>,
    available: AtomicBool,
}

fn valid_id(id: &str) -> bool {
    Uuid::parse_str(id).is_ok_and(|v| v.to_string() == id)
}

fn nodes(host: &str) -> Option<Vec<Value>> {
    configured_nodes(
        host,
        &std::env::var("CHAT_CALL_STUN_URLS").unwrap_or_default(),
        &std::env::var("CHAT_CALL_STUN_PORT").unwrap_or_default(),
    )
}

fn configured_nodes(host: &str, endpoints: &str, port: &str) -> Option<Vec<Value>> {
    static VALID: LazyLock<Regex> =
        LazyLock::new(|| Regex::new(r"^stuns?:[A-Za-z0-9.\[\]:-]+$").unwrap());
    let mut result = Vec::new();
    for endpoint in endpoints.split(',')
        .map(str::trim)
        .filter(|s| !s.is_empty())
    {
        if !VALID.is_match(endpoint) {
            return None;
        }
        result.push(
            json!({"id":format!("owned-{}",result.len()),"label":endpoint,"urls":[endpoint]}),
        );
    }
    if result.is_empty() {
        let port = if port.is_empty() { "3478" } else { port };
        let authority = host.parse::<axum::http::uri::Authority>().ok()?;
        let name = authority.host();
        if name.trim_matches(['[', ']']).is_empty() {
            return None;
        }
        let url = format!("stun:{name}:{port}");
        if !VALID.is_match(&url) {
            return None;
        }
        result.push(json!({"id":"owned-0","label":"MyScoutee","urls":[url]}));
    }
    Some(result)
}

async fn probe(
    host: &str,
    port: u16,
    fill: impl FnOnce(&mut [u8]) -> Result<(), ring::error::Unspecified>,
) -> std::io::Result<bool> {
    let socket = UdpSocket::bind("0.0.0.0:0").await?;
    socket.connect((host, port)).await?;
    let mut request = [0u8; 20];
    request[..8].copy_from_slice(&[0, 1, 0, 0, 0x21, 0x12, 0xa4, 0x42]);
    if fill(&mut request[8..]).is_err() {
        return Ok(false);
    }
    socket.send(&request).await?;
    let mut reply = [0u8; 2048];
    let n = socket.recv(&mut reply).await?;
    Ok(binding_response(&request, &reply[..n]))
}

fn binding_response(request: &[u8; 20], reply: &[u8]) -> bool {
    reply.len() >= 20
        && reply[..2] == [1, 1]
        && u16::from_be_bytes([reply[2], reply[3]]) as usize <= reply.len() - 20
        && reply[4..20] == request[4..20]
}
impl SessionRegistry {
    pub(super) fn check_calls(self: &Arc<Self>, host: String, port: u16) -> tokio::task::JoinHandle<()> {
        let weak = Arc::downgrade(self);
        tokio::spawn(async move {
            while weak.strong_count() > 0 {
                let available = matches!(
                    timeout(Duration::from_millis(800), probe(&host, port, |id| SystemRandom::new().fill(id))).await,
                    Ok(Ok(true))
                );
                let Some(registry) = weak.upgrade() else { break };
                registry.publish_availability(available);
                drop(registry);
                tokio::time::sleep(Duration::from_secs(5)).await;
            }
        })
    }
    fn publish_availability(&self, available: bool) {
        if self.calls.available.swap(available, Ordering::Relaxed) == available {
            return;
        }
        for ((_, id), refs) in self.rooms.read().unwrap().iter() {
            for s in refs.values() {
                s.send(json!({"type":"call","kind":"availability","chatId":id,"available":available}));
            }
        }
    }

    pub(super) fn disconnect_call(&self, s: &Session) {
        let mut calls = self.calls.rooms.lock().unwrap();
        let sessions = self.rooms.read().unwrap();
        if let Some(room) = calls.get_mut(&s.room) {
            if let Some(refs) = sessions.get(&s.room) {
                if room.leave(s, refs) {
                    calls.remove(&s.room);
                }
            } else {
                calls.remove(&s.room);
            }
        }
    }
}

impl Room {
    fn index(&self, id: &str) -> Option<usize> {
        self.participants.iter().position(|p| p.session_id == id)
    }
    fn send(&self, s: &Session, kind: &str, sender: Option<&str>, data: Option<&str>) {
        let roster = kind == "roster";
        s.send(json!({"type":"call","kind":kind,"chatId":s.room.1,"callId":self.id,"senderSessionId":sender,
 "selfSessionId":roster.then_some(&s.id),"participants":roster.then_some(&self.participants),
 "data":data,"video":self.video,"nodeId":self.node,"error":null,"epoch":self.epoch}));
    }
    fn roster(&mut self, refs: &HashMap<String, Session>) {
        for p in &mut self.participants {
            p.muted_by_admin = self.muted.contains(&p.user_id);
        }
        for p in &self.participants {
            if let Some(s) = refs.get(&p.session_id) {
                self.send(s, "roster", None, None);
            }
        }
    }
    fn leave(&mut self, s: &Session, refs: &HashMap<String, Session>) -> bool {
        let Some(idx) = self.index(&s.id) else {
            return false;
        };
        self.participants.remove(idx);
        if self.participants.is_empty() {
            for peer in refs.values() {
                self.send(peer, "ended", None, None);
            }
            return true;
        }
        self.roster(refs);
        false
    }
}

impl Chats<'_> {
    pub(super) async fn call(&self, s: &Session, value: Value) -> Option<()> {
        let req: Request = serde_json::from_value(value).ok()?;
        let id = &s.room.1;
        let snap = self.require(id).await.ok()?;
        let mut moderator = admin(&snap.actor);
        if !moderator
            && matches!(req.action.as_str(), "join" | "mute")
            && let Some(check) = self.presentation.moderate
        {
            moderator = check(self.db, snap.chat(), &snap.actor).await.ok()?;
        }
        let registry = &self.sessions;
        let mut calls = registry.calls.rooms.lock().unwrap();
        let sessions = registry.rooms.read().unwrap();
        let refs = sessions.get(&s.room)?;
        refs.get(&s.id)?;
        let available = registry.calls.available.load(Ordering::Relaxed);
        if req.action == "configuration" {
            s.send(json!({"type":"call","chatId":id,"kind":"configuration","nodes":nodes(&s.host)?,"available":available}));
            if let Some(room) = calls.get(&s.room) {
                room.send(s, "invite", None, None);
            }
            return Some(());
        }
        if !valid_id(&req.call_id)
            || calls
                .get(&s.room)
                .is_some_and(|room| room.id != req.call_id)
        {
            return None;
        }
        if req.action == "join" {
            static BUNDLE: LazyLock<Regex> =
                LazyLock::new(|| Regex::new("^[A-Za-z0-9+/]+={0,2}$").unwrap());
            let bundle = req.bundle?;
            let client_id = req.client_id?;
            let node = req.node_id?;
            if !available
                || bundle.len() > 8192
                || !BUNDLE.is_match(&bundle)
                || !valid_id(&client_id)
                || !nodes(&s.host)?.iter().any(|n| n["id"] == node)
            {
                return None;
            }
            let created = !calls.contains_key(&s.room);
            let room = calls.entry(s.room.clone()).or_insert_with(|| Room {
                id: req.call_id,
                node: node.clone(),
                video: req.video.unwrap_or(false),
                epoch: 0,
                participants: Vec::new(),
                muted: HashSet::new(),
            });
            if room.node != node {
                return None;
            }
            let participant = Participant {
                session_id: s.id.clone(),
                user_id: s.user.clone(),
                bundle,
                client_id,
                video: req.video.unwrap_or(false),
                moderator,
                muted_by_admin: room.muted.contains(&s.user),
            };
            if room
                .participants
                .iter()
                .any(|p| p.client_id == participant.client_id && p.session_id != s.id)
            {
                return None;
            }
            if let Some(idx) = room.index(&s.id) {
                if room.participants[idx] != participant {
                    return None;
                }
            } else {
                if room.participants.len() >= 16 {
                    return None;
                }
                room.participants.push(participant);
            }
            room.roster(refs);
            if created {
                for peer in refs.values().filter(|p| p.id != s.id) {
                    room.send(peer, "invite", Some(&s.id), None);
                }
            }
            return Some(());
        }
        let room = calls.get_mut(&s.room)?;
        if req.action == "decline" {
            for peer in refs.values().filter(|p| room.index(&p.id).is_some()) {
                room.send(peer, "declined", Some(&s.id), None);
            }
            return Some(());
        }
        let idx = room.index(&s.id)?;
        let target = req
            .target_session_id
            .as_deref()
            .and_then(|id| room.index(id));
        match req.action.as_str() {
            "leave" => {
                if room.leave(s, refs) {
                    calls.remove(&s.room);
                }
            }
            "mute" => {
                let user = &room.participants[target?].user_id;
                if !moderator || *user == s.user {
                    return None;
                }
                if req.muted? {
                    room.muted.insert(user.clone());
                } else {
                    room.muted.remove(user);
                }
                room.roster(refs);
            }
            "commit" | "signal" => {
                let data = req.data?;
                if data.encode_utf16().count() > 49152 {
                    return None;
                }
                let kind = if req.action == "commit" {
                    if idx != 0 || req.epoch? != room.epoch {
                        return None;
                    }
                    room.epoch += 1;
                    "mls"
                } else {
                    if target? == idx {
                        return None;
                    }
                    "signal"
                };
                for peer in refs
                    .values()
                    .filter(|p| p.id != s.id && room.index(&p.id).is_some())
                {
                    room.send(peer, kind, Some(&s.id), Some(&data));
                }
                if kind == "mls" {
                    s.send(json!({"type":"call","chatId":id,"kind":"committed","callId":room.id,"epoch":room.epoch}));
                }
            }
            _ => return None,
        }
        Some(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    use super::super::test_support::chats;
    use crate::{common::redis::Client, mongo_test::{Mongo, cursor}};
    use mongodb::bson::doc;

    const ID: &str = "11111111-2222-3333-4444-555555555555";

    fn join() -> Value {
        json!({"action":"join", "callId":ID, "bundle":"AQ==", "nodeId":"owned-0",
               "clientId":Uuid::new_v4().to_string()})
    }

    fn next(rx: &mut tokio::sync::mpsc::Receiver<Arc<str>>, kind: &str) -> Value {
        let event: Value = serde_json::from_str(&rx.try_recv().unwrap()).unwrap();
        assert_eq!(event["kind"], kind);
        event
    }

    async fn database(count: usize) -> Mongo {
        let rows = cursor("chats", vec![doc! {"id":"room", "ownerUserId":"host", "memberIds":["host","peer"]}]);
        Mongo::new(vec![rows; count]).await
    }

    #[tokio::test]
    async fn call_membership_moderation_and_disconnect() {
        let mongo = database(20).await;
        let redis = Client::new("127.0.0.1:0").unwrap();
        let host = doc! {"userId":"host", "hostTier":"admin"};
        let peer = doc! {"userId":"peer"};
        let a = chats(&mongo, &host, &redis);
        let mut b = chats(&mongo, &peer, &redis);
        let registry = &a.sessions;
        b.sessions = registry.clone();
        let (mut h, mut first) = registry.register(false, "room", "host");
        let (mut p, mut second) = registry.register(false, "room", "peer");
        h.host = "host.example".into();
        p.host = h.host.clone();
        let config = json!({"action":"configuration"});
        a.call(&h, config.clone()).await.unwrap();
        assert_eq!(next(&mut first, "configuration")["available"], false);
        let request = join();
        assert!(a.call(&h, request.clone()).await.is_none());
        registry.publish_availability(true);
        registry.publish_availability(true);
        assert_eq!(next(&mut first, "availability")["available"], true);
        next(&mut second, "availability");
        a.call(&h, request.clone()).await.unwrap();
        assert_eq!(next(&mut first, "roster")["selfSessionId"], h.id);
        assert_eq!(next(&mut second, "invite")["senderSessionId"], h.id);
        a.call(&h, request.clone()).await.unwrap();
        next(&mut first, "roster");
        assert!(a.call(&h, join()).await.is_none());
        assert!(b.call(&p, request).await.is_none());
        b.call(&p, config.clone()).await.unwrap();
        next(&mut second, "configuration");
        next(&mut second, "invite");
        b.call(&p, json!({"action":"decline","callId":ID})).await.unwrap();
        assert_eq!(next(&mut first, "declined")["senderSessionId"], p.id);
        b.call(&p, join()).await.unwrap();
        next(&mut first, "roster");
        next(&mut second, "roster");
        let mute = |id: &str, muted: bool| json!({"action":"mute","callId":ID,"targetSessionId":id,"muted":muted});
        assert!(b.call(&p, mute(&h.id, true)).await.is_none());
        assert!(a.call(&h, mute(&h.id, true)).await.is_none());
        for muted in [true, false] {
            a.call(&h, mute(&p.id, muted)).await.unwrap();
            let members = next(&mut first, "roster");
            assert_eq!(members["participants"][0]["moderator"], true);
            assert_eq!(members["participants"][1]["mutedByAdmin"], muted);
            next(&mut second, "roster");
        }
        let commit = json!({"action":"commit","callId":ID,"epoch":0,"data":"opaque"});
        assert!(b.call(&p, commit.clone()).await.is_none());
        a.call(&h, commit.clone()).await.unwrap();
        assert_eq!(next(&mut first, "committed")["epoch"], 1);
        assert_eq!(next(&mut second, "mls")["data"], "opaque");
        assert!(a.call(&h, commit).await.is_none());
        b.call(&p, json!({"action":"signal","callId":ID,"targetSessionId":h.id,"data":"opaque"})).await.unwrap();
        assert_eq!(next(&mut first, "signal")["senderSessionId"], p.id);
        let leave = json!({"action":"leave","callId":ID});
        b.call(&p, leave.clone()).await.unwrap();
        assert_eq!(next(&mut first, "roster")["participants"].as_array().unwrap().len(), 1);
        registry.unregister(&p);
        assert!(b.call(&p, config).await.is_none());
        a.call(&h, leave).await.unwrap();
        next(&mut first, "ended");
        assert!(registry.calls.rooms.lock().unwrap().is_empty());
        assert_eq!(mongo.commands().len(), 20);
    }

    #[tokio::test]
    async fn invalid_call_inputs_and_moderation_errors_leave_no_membership() {
        let mongo = database(15).await;
        let redis = Client::new("127.0.0.1:0").unwrap();
        let profile = doc! {"userId":"host"};
        let mut service = chats(&mongo, &profile, &redis);
        let registry = &service.sessions;
        registry.publish_availability(true);
        let (mut session, mut rx) = registry.register(false, "room", "host");
        session.host = "host.example".into();
        assert!(service.call(&session, Value::Null).await.is_none());
        assert!(service.call(&session, json!({"action":"join","callId":"bad"})).await.is_none());
        assert!(service.call(&session, json!({"action":"leave","callId":ID})).await.is_none());
        for (key, value) in [
            ("bundle", json!("a".repeat(8193))),
            ("bundle", json!("%%")),
            ("video", json!("true")),
            ("clientId", json!("invalid")),
            ("nodeId", json!("unknown")),
        ] {
            let mut request = join();
            request[key] = value;
            assert!(service.call(&session, request).await.is_none());
        }
        service.presentation.moderate = Some(|_, _, _| Box::pin(async { Err(mongodb::error::Error::custom("offline")) }));
        assert!(service.call(&session, join()).await.is_none());
        assert!(registry.calls.rooms.lock().unwrap().is_empty());
        service.presentation.moderate = Some(|_, _, _| Box::pin(async { Ok(true) }));
        service.call(&session, join()).await.unwrap();
        assert_eq!(next(&mut rx, "roster")["participants"][0]["moderator"], true);
        for invalid in [
            json!({"action":"leave", "callId":Uuid::new_v4().to_string()}),
            json!({"action":"mute","callId":ID}),
            json!({"action":"signal","callId":ID,"data":"a".repeat(49153)}),
            json!({"action":"signal","callId":ID,"data":"opaque","targetSessionId":session.id}),
            json!({"action":"unknown","callId":ID}),
        ] {
            assert!(service.call(&session, invalid).await.is_none());
        }
        let (mut peer, mut events) = registry.register(false, "room", "host");
        peer.host = session.host.clone();
        service.call(&peer, join()).await.unwrap();
        next(&mut events, "roster");
        registry.unregister(&session);
        assert_eq!(next(&mut events, "roster")["participants"][0]["sessionId"], peer.id);
        registry.unregister(&peer);
        assert!(registry.calls.rooms.lock().unwrap().is_empty());
        assert!(service.call(&peer, join()).await.is_none());
        assert_eq!(mongo.commands().len(), 15);
    }

    #[tokio::test]
    async fn binding_probe_only_updates_registered_sockets() {
        let mock = UdpSocket::bind("127.0.0.1:0").await.unwrap();
        let port = mock.local_addr().unwrap().port();
        let registry = Arc::new(SessionRegistry::default());
        let (s, mut events) = registry.register(false, "room", "host");
        registry.check_calls("127.0.0.1".into(), port);
        let mut reply = [0; 20];
        let (size, from) = timeout(Duration::from_secs(2), mock.recv_from(&mut reply))
            .await.unwrap().unwrap();
        assert_eq!(size, 20);
        assert_eq!(reply[..8], [0, 1, 0, 0, 0x21, 0x12, 0xa4, 0x42]);
        reply[0] = 1;
        mock.send_to(&reply, from).await.unwrap();
        let message = timeout(Duration::from_secs(2), events.recv()).await.unwrap().unwrap();
        assert_eq!(serde_json::from_str::<Value>(&message).unwrap(),
            json!({"type":"call","kind":"availability","chatId":"room","available":true}));
        registry.unregister(&s);
        registry.publish_availability(false);
        assert!(events.try_recv().is_err());
    }

    #[tokio::test]
    async fn failed_entropy_never_sends_a_binding_request() {
        let mock = UdpSocket::bind("127.0.0.1:0").await.unwrap();
        let port = mock.local_addr().unwrap().port();
        assert!(!probe("127.0.0.1", port, |_| Err(ring::error::Unspecified)).await.unwrap());
        assert_eq!(mock.try_recv(&mut [0; 20]).unwrap_err().kind(), std::io::ErrorKind::WouldBlock);
    }

    #[tokio::test]
    async fn dropping_the_registry_stops_pending_probes() {
        let mock = UdpSocket::bind("127.0.0.1:0").await.unwrap();
        let port = mock.local_addr().unwrap().port();
        for in_flight in [false, true] {
            let registry = Arc::new(SessionRegistry::default());
            let task = registry.check_calls("127.0.0.1".into(), port);
            let mut reply = [0; 20];
            if in_flight {
                let (_, from) = timeout(Duration::from_secs(2), mock.recv_from(&mut reply))
                    .await.unwrap().unwrap();
                drop(registry);
                reply[0] = 1;
                mock.send_to(&reply, from).await.unwrap();
            } else {
                drop(registry);
            }
            timeout(Duration::from_secs(2), task).await.unwrap().unwrap();
        }
    }

    #[tokio::test]
    async fn capacity_and_node_conflicts_preserve_existing_members() {
        let mongo = database(19).await;
        let redis = Client::new("127.0.0.1:0").unwrap();
        let profile = doc! {"userId":"host"};
        let service = chats(&mongo, &profile, &redis);
        let registry = &service.sessions;
        registry.publish_availability(true);
        let mut members = vec![];
        let first = join();
        for index in 0..17 {
            let (mut session, events) = registry.register(false, "room", "host");
            session.host = "host.example".into();
            let request = if index == 0 { first.clone() } else { join() };
            assert_eq!(service.call(&session, request).await.is_some(), index < 16);
            members.push((session, events));
        }
        let host = &members[0].0;
        service.call(host, first.clone()).await.unwrap();
        {
            let mut calls = registry.calls.rooms.lock().unwrap();
            let room = calls.get_mut(&host.room).unwrap();
            assert_eq!(room.participants.len(), 16);
            room.node = "owned-1".into();
            room.roster(&HashMap::new());
        }
        assert!(service.call(host, first).await.is_none());
        for (session, _) in &members[..16] {
            registry.unregister(session);
        }
        assert!(registry.calls.rooms.lock().unwrap().is_empty());
        assert_eq!(mongo.commands().len(), 19);
    }

    #[test]
    fn configuration_uses_only_valid_hosts_or_the_configured_nodes() {
        for host in ["", ":443", "[]:8080", "bad/path"] {
            assert!(configured_nodes(host, "", "").is_none(), "{host}");
        }
        assert!(configured_nodes("chat.example", "", "a/b").is_none());
        let local = configured_nodes("chat.example:8000", ", ", "").unwrap();
        assert_eq!(local[0]["urls"][0], "stun:chat.example:3478");
        let ipv6 = configured_nodes("[::1]:8080", "", "3479").unwrap();
        assert_eq!(ipv6[0]["urls"][0], "stun:[::1]:3479");
        let list = configured_nodes("", "stun:first, , stuns:second:443", "").unwrap();
        assert_eq!(list.len(), 2);
        assert_eq!(list[1], json!({"id":"owned-1","label":"stuns:second:443","urls":["stuns:second:443"]}));
        assert!(configured_nodes("", "stun:first,invalid", "").is_none());
    }

    #[test]
    fn availability_requires_a_complete_reply_for_this_request() {
        let request = [0; 20];
        let mut reply = [0; 20];
        assert!(!binding_response(&request, &reply[..19]));
        assert!(!binding_response(&request, &reply));
        reply[..2].copy_from_slice(&[1, 1]);
        reply[3] = 4;
        assert!(!binding_response(&request, &reply));
        reply[3] = 0;
        reply[19] = 5;
        assert!(!binding_response(&request, &reply));
        reply[19] = 0;
        assert!(binding_response(&request, &reply));
    }
}
