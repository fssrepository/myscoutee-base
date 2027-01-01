use crate::domain::{
    accounts::auth::Authenticated,
    chat::{
        controller::chats::{ChatState, chats},
        handshake,
        mapper::chat::text,
    },
};
use axum::{
    Extension,
    extract::{WebSocketUpgrade, ws::Message},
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

pub async fn acknowledge_close(socket: &mut axum::extract::ws::WebSocket) {
    // Tungstenite queues the reply when it reads Close. Flush it before dropping the socket.
    let _ = tokio::time::timeout(Duration::from_secs(10), socket.flush()).await;
}

pub(crate) async fn serve(
    a: Authenticated,
    Extension(state): Extension<ChatState>,
    uri: Uri,
    h: HeaderMap,
    upgrade: WebSocketUpgrade,
) -> Result<Response, StatusCode> {
    if !allowed_origin(&h) {
        return Err(StatusCode::FORBIDDEN);
    }
    let attrs = handshake(&uri, &h)?;
    let id = attrs.get("chatId").ok_or(StatusCode::BAD_REQUEST)?.clone();
    let snapshot = chats(&a, state.clone())?.require(&id).await?;
    let user = text(&snapshot.actor, "userId").to_owned();
    Ok(upgrade.max_message_size(65536).on_upgrade(move|mut socket|async move{
 let Ok(chats)=chats(&a,state)else{return};
 let (mut session,mut incoming)=chats.sessions.register(chats.demo,&id,&user);
 session.host=h.get("host").and_then(|v|v.to_str().ok()).unwrap_or_default().to_string();
 loop{
 tokio::select!{
 frame=socket.recv()=>match frame{
 Some(Ok(Message::Text(raw)))=>chats.socket_request(&mut session,raw.as_str()).await,
 Some(Ok(Message::Ping(_)|Message::Pong(_)))=>continue,
 Some(Ok(Message::Close(_)))=>{acknowledge_close(&mut socket).await; break},
 _=>break,
 },
 Some(payload)=incoming.recv()=>{
 if !chats.can_deliver_frame(&id, &payload).await { break; }
 if !matches!(tokio::time::timeout(Duration::from_secs(10),socket.send(Message::Text(payload.to_string().into()))).await,Ok(Ok(()))){break}
 }
 }
 }
 chats.sessions.unregister(&session);
 }))
}
