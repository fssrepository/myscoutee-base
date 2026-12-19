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
    let fallback = if std::env::var("SPRING_PROFILES_ACTIVE").as_deref() == Ok("prod") {
        "https://localhost,https://127.0.0.1,http://localhost:8080,http://127.0.0.1:8080"
    } else {
        "http://localhost,http://localhost:4200,https://localhost,https://localhost:4200"
    };
    let configured =
        std::env::var("WEBSOCKET_ALLOWED_ORIGIN_PATTERNS").unwrap_or_else(|_| fallback.to_owned());
    configured.split([',', ';']).any(|s| {
        let expression = regex::escape(s.trim()).replace(r"\*", "[^/]*");
        regex::Regex::new(&format!("(?i)^{expression}$")).is_ok_and(|r| r.is_match(origin))
    })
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
 session.host=h.get("host").and_then(|v|v.to_str().ok()).unwrap_or("localhost").to_string();
 loop{
 tokio::select!{
 frame=socket.recv()=>match frame{
 Some(Ok(Message::Text(raw)))=>chats.socket_request(&mut session,raw.as_str()).await,
 Some(Ok(Message::Ping(_)|Message::Pong(_)))=>continue,
 Some(Ok(Message::Close(_)))=>{acknowledge_close(&mut socket).await; break},
 _=>break,
 },
 Some(payload)=incoming.recv()=>{
 if (id.starts_with("c-case-") && chats.presentation.restrict.is_some() || payload.contains(r#""type":"call""#)) && chats.require(&id).await.is_err(){break}
 if !matches!(tokio::time::timeout(Duration::from_secs(10),socket.send(Message::Text(payload.to_string().into()))).await,Ok(Ok(()))){break}
 }
 }
 }
 chats.sessions.unregister(&session);
 }))
}
