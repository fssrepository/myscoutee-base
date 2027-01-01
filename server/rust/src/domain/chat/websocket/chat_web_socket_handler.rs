use crate::domain::{
    accounts::auth::Authenticated,
    chat::{
        controller::chats::ChatState,
        service::chat::Chats,
        handshake,
        mapper::chat::text,
    },
};
use axum::{
    Extension,
    extract::{WebSocketUpgrade, ws::{Message, rejection::WebSocketUpgradeRejection}},
    http::{HeaderMap, StatusCode, Uri},
    response::Response,
};
use futures_util::SinkExt;
use std::time::Duration;

pub fn allowed_origin(headers: &HeaderMap) -> bool {
    let Some(origin) = headers.get("origin") else {
        return true;
    };
    let Ok(origin) = origin.to_str() else {
        return false;
    };
    let Ok(uri) = origin.parse::<Uri>() else {
        return false;
    };
    let Some(host) = uri.authority() else {
        return false;
    };
    if headers
        .get("host")
        .and_then(|v| v.to_str().ok())
        .is_some_and(|h| h.eq_ignore_ascii_case(host.as_str()))
    {
        return true;
    }
    let prod = std::env::var("SPRING_PROFILES_ACTIVE").as_deref() == Ok("prod");
    matches_origin(origin, &crate::common::bootstrap::websocket_origins(prod))
}

fn matches_origin(origin: &str, patterns: &[String]) -> bool {
    patterns.iter().any(|s| {
        let expression = regex::escape(s.trim()).replace(r"\*", "[^/]*");
        regex::Regex::new(&format!("(?i)^{expression}$")).is_ok_and(|r| r.is_match(origin))
    })
}

pub async fn acknowledge_close(socket: &mut axum::extract::ws::WebSocket) {
    // Tungstenite queues the reply when it reads Close. Flush it before dropping the socket.
    let _ = tokio::time::timeout(Duration::from_secs(10), socket.flush()).await;
}

async fn deliver(
    socket: &mut (impl futures_util::Sink<Message> + Unpin),
    chats: &Chats<'_>,
    id: &str,
    payload: &str,
) -> bool {
    if !chats.can_deliver_frame(id, payload).await {
        return false;
    }
    let send = socket.send(Message::Text(payload.to_owned().into()));
    matches!(tokio::time::timeout(Duration::from_secs(10), send).await, Ok(Ok(())))
}

pub(crate) async fn serve(
    a: Authenticated,
    Extension(state): Extension<ChatState>,
    uri: Uri,
    h: HeaderMap,
    upgrade: Result<WebSocketUpgrade, WebSocketUpgradeRejection>,
) -> Result<Response, StatusCode> {
    if !allowed_origin(&h) {
        return Err(StatusCode::FORBIDDEN);
    }
    let attrs = handshake(&uri, &h)?;
    let id = attrs.get("chatId").ok_or(StatusCode::BAD_REQUEST)?.clone();
    let profile = a.principal.user.ok_or(StatusCode::UNAUTHORIZED)?;
    let snapshot = state.clone().for_profile(&a.db, &a.redis, a.demo, &profile).require(&id).await?;
    let user = text(&snapshot.actor, "userId").to_owned();
    let upgrade = upgrade.map_err(|reason| match reason {
        WebSocketUpgradeRejection::InvalidConnectionHeader(_)
        | WebSocketUpgradeRejection::InvalidUpgradeHeader(_) => StatusCode::UPGRADE_REQUIRED,
        _ => StatusCode::BAD_REQUEST,
    })?;
    Ok(upgrade.max_message_size(65536).on_upgrade(move |mut socket| async move {
        let chats = state.for_profile(&a.db, &a.redis, a.demo, &profile);
        let (mut session, mut incoming) = chats.sessions.register(chats.demo, &id, &user);
        session.host = h.get("host").and_then(|v| v.to_str().ok()).unwrap_or_default().to_string();
        let overloaded = session.overloaded.clone();
        loop {
            tokio::select! {
                _ = overloaded.notified() => break,
                frame = socket.recv() => match frame {
                    Some(Ok(Message::Text(raw))) => chats.socket_request(&mut session, raw.as_str()).await,
                    Some(Ok(Message::Ping(_) | Message::Pong(_))) => continue,
                    Some(Ok(Message::Close(_))) => {
                        acknowledge_close(&mut socket).await;
                        break;
                    }
                    _ => break,
                },
                Some(payload) = incoming.recv() => {
                    if !deliver(&mut socket, &chats, &id, &payload).await { break; }
                }
            }
        }
        chats.sessions.unregister(&session);
    }))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::{domain::chat::controller::test_support::actor, mongo_test::{Mongo, cursor}};
    use axum::{Router, routing::get};
    use mongodb::bson::doc;
    use std::sync::Arc;
    use tokio::{io::{AsyncReadExt, AsyncWriteExt}, net::TcpListener, time::timeout};

    #[test]
    fn origin_validation_checks_the_authority_and_anchored_patterns() {
        let mut headers = HeaderMap::new();
        assert!(allowed_origin(&headers));
        for raw in [b"\xff".as_slice(), b"not a url", b"/path"] {
            headers.insert("origin", axum::http::HeaderValue::from_bytes(raw).unwrap());
            assert!(!allowed_origin(&headers));
        }
        headers.insert("origin", "https://App.example:8080".parse().unwrap());
        headers.insert("host", "app.example:8080".parse().unwrap());
        assert!(allowed_origin(&headers));
        let patterns = ["https://*.example".to_string()];
        assert!(matches_origin("https://App.Example", &patterns));
        assert!(!matches_origin("https://app.example.invalid", &patterns));
        assert!(!matches_origin("https://elsewhere/app.example", &patterns));
    }

    #[tokio::test]
    async fn delivery_stops_on_lost_access_or_failed_send() {
        let mongo = Mongo::new(vec![cursor("chats", vec![])]).await;
        let auth = actor(&mongo, "v");
        let service = crate::domain::chat::controller::chats::chats(&auth, ChatState::for_test()).unwrap();
        let mut sink = futures_util::sink::drain();
        assert!(!deliver(&mut sink, &service, "room", r#"{"type":"call"}"#).await);
        assert_eq!(mongo.commands().len(), 1);
        let mut closed = futures_util::sink::unfold((), |_, _: Message| std::future::ready(Err(())));
        assert!(!deliver(&mut closed, &service, "room", "{}").await);
    }

    #[tokio::test]
    async fn handshake_requires_room_before_upgrade_and_closes_only_the_active_socket() {
        let room = cursor("chats", vec![doc! {"id":"room","ownerUserId":"v"}]);
        let mongo = Arc::new(Mongo::new(vec![
            cursor("chats", vec![]), room.clone(), room.clone(), room.clone(), room.clone(), room.clone(), room,
            cursor("chats", vec![]),
        ]).await);
        let state = ChatState::for_test();
        let db = mongo.clone();
        let app = Router::new().route("/ws", get(move |state, uri, headers, upgrade| {
            serve(actor(&db, "v"), state, uri, headers, upgrade)
        })).layer(Extension(state.clone()));
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let root = format!("http://{}/ws", listener.local_addr().unwrap());
        let server = tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
        let http = reqwest::Client::builder().no_proxy().timeout(Duration::from_secs(3)).build().unwrap();
        let url = format!("{root}?chatId=room&userId=spoof");
        let bad_origin = http.get(&url).header("origin", "https://foreign.invalid").send().await.unwrap();
        assert_eq!(bad_origin.status(), StatusCode::FORBIDDEN);
        for (query, expected) in [
            ("", StatusCode::BAD_REQUEST),
            ("?chatId=absent", StatusCode::NOT_FOUND),
            ("?chatId=room", StatusCode::UPGRADE_REQUIRED),
        ] {
            assert_eq!(http.get(format!("{root}{query}")).send().await.unwrap().status(), expected);
        }
        let upgrade = || http.get(&url).header("connection", "Upgrade");
        assert_eq!(upgrade().send().await.unwrap().status(), StatusCode::UPGRADE_REQUIRED);
        let upgrade = || upgrade().header("upgrade", "websocket").header("sec-websocket-version", "13");
        assert_eq!(upgrade().send().await.unwrap().status(), StatusCode::BAD_REQUEST);
        for end in [0x88, 0x82, 0x81] {
            let response = upgrade().header("sec-websocket-key", "MDEyMzQ1Njc4OWFiY2RlZg==").send().await.unwrap();
            assert_eq!(response.status(), StatusCode::SWITCHING_PROTOCOLS);
            let mut socket = response.upgrade().await.unwrap();
            timeout(Duration::from_secs(3), async {
                // Empty masked ping/pong, then malformed text "{" and a close or binary frame.
                socket.write_all(&[0x89,128,1,2,3,4, 0x8a,128,1,2,3,4, 0x81,129,1,2,3,4,b'{' ^ 1]).await.unwrap();
                assert_eq!(socket.read_u16().await.unwrap(), 0x8a00);
                assert_eq!(socket.read_u8().await.unwrap(), 0x81);
                let len = match socket.read_u8().await.unwrap() {
                    126 => socket.read_u16().await.unwrap() as usize,
                    n => n as usize,
                };
                let mut payload = vec![0; len];
                socket.read_exact(&mut payload).await.unwrap();
                let event: serde_json::Value = serde_json::from_slice(&payload).unwrap();
                assert_eq!(event["chatId"], "room");
                assert_eq!(event["error"], "Invalid chat request.");
                assert!(state.connected(false, "room", "v"));
                assert!(!state.connected(false, "room", "spoof"));
                if end == 0x81 {
                    // A call error is sensitive too. The viewer lost access after connecting.
                    let call = br#"{"type":"call"}"#;
                    socket.write_all(&[end,128 + call.len() as u8,0,0,0,0]).await.unwrap();
                    socket.write_all(call).await.unwrap();
                } else {
                    socket.write_all(&[end,128,1,2,3,4]).await.unwrap();
                }
                if end == 0x88 {
                    assert_eq!(socket.read_u16().await.unwrap(), 0x8800);
                }
                assert_eq!(socket.read(&mut [0]).await.unwrap(), 0);
                assert!(!state.connected(false, "room", "v"));
            }).await.unwrap();
        }
        assert_eq!(mongo.commands().len(), 8);
        server.abort();
    }
}
