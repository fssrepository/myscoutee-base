use crate::domain::{
    accounts::{AccountLogin, auth::Authenticated},
    chat::service::chat::{Chats, Presentation},
};
use axum::{
    Extension, Json, Router,
    extract::{Path, Query, rejection::JsonRejection},
    http::StatusCode,
    routing::{get, post},
};
use serde::Deserialize;
use serde_json::Value;
use std::sync::Arc;

use super::super::service::chat_web_socket_session_registry::SessionRegistry;
#[derive(Clone)]
pub struct ChatState {
    #[cfg(feature = "transport")]
    inbox: Option<Arc<crate::common::transport::Client>>,
    notifications: crate::domain::notifications::Routing,
    presentation: Presentation,
    sessions: Arc<SessionRegistry>,
    config: Arc<crate::domain::platform::Runtime>,
}
impl ChatState {
    #[cfg(feature = "transport")]
    pub fn with_inbox(mut self, client: Arc<crate::common::transport::Client>) -> Self {
        self.inbox = Some(client);
        self
    }
    pub fn connected(&self, demo: bool, chat: &str, user: &str) -> bool {
        self.sessions.connected(demo, chat, user)
    }
    pub fn for_profile<'a>(
        self,
        db: &'a mongodb::Database,
        redis: &'a crate::common::redis::Client,
        demo: bool,
        profile: &'a mongodb::bson::Document,
    ) -> Chats<'a> {
        Chats {
            #[cfg(feature = "transport")]
            inbox_client: self.inbox,
            notifications: self.notifications,
            db,
            redis,
            demo,
            profile,
            presentation: self.presentation,
            sessions: self.sessions,
            firebase: self.config.firebase_enabled(),
        }
    }
    /// Outgoing chat operations have no local sockets, Redis listener or call timer.
    #[cfg(feature = "transport")]
    pub fn client(login: &AccountLogin, presentation: Presentation) -> Self {
        Self {
            presentation,
            #[cfg(feature = "transport")]
            inbox: None,
            notifications: login.notifications,
            sessions: Arc::default(),
            config: login.config.clone(),
        }
    }

    pub fn new(login: &AccountLogin, presentation: Presentation) -> Self {
        Self {
            presentation,
            #[cfg(feature = "transport")]
            inbox: None,
            notifications: login.notifications,
            sessions: SessionRegistry::start(login.databases.redis.clone()),
            config: login.config.clone(),
        }
    }
}
pub fn routes(login: Arc<AccountLogin>, state: ChatState) -> Router {
    Router::new()
        .route(
            "/activities/chats/ws",
            get(crate::domain::chat::websocket::chat_web_socket_handler::serve),
        )
        .route("/navigator/chat-access", get(access_snapshot))
        .route("/navigator/chat-access/{userId}", axum::routing::put(change_access))
        .route("/navigator/contacts/blocked", get(blocked_page))
        .route("/activities/chats", get(list))
        .route("/activities/chats/page", get(page))
        .route(
            "/activities/chats/{chatId}/messages",
            get(messages).post(send),
        )
        .route(
            "/activities/chats/{chatId}/messages/{messageId}/{action}",
            post(mutate),
        )
        .route("/activities/chats/{chatId}/members/page", get(members))
        .route("/activities/chats/{chatId}/leave", post(leave))
        .route("/activities/chats/contact", post(contact))
        .route("/activities/chats/by-id/{chatId}", get(by_id))
        .route("/activities/chats/{chatId}/header-sync", get(header))
        .layer(Extension(state))
        .with_state(login)
}

pub fn chats(a: &Authenticated, state: ChatState) -> Result<Chats<'_>, StatusCode> {
    let profile = a.principal.user.as_ref().ok_or(StatusCode::UNAUTHORIZED)?;
    Ok(state.for_profile(&a.db, &a.redis, a.demo, profile))
}

#[derive(Deserialize)]
struct Identity {
    #[serde(rename = "userId")]
    _user_id: String,
}
#[derive(Deserialize)]
struct Header {
    #[serde(rename = "userId")]
    _user_id: String,
    #[serde(rename = "knownRevision")]
    known: Option<i64>,
}
async fn access_snapshot(
    a: Authenticated,
    Extension(p): Extension<ChatState>,
) -> Result<Json<Value>, StatusCode> {
    Ok(Json(chats(&a, p)?.access_snapshot(None, None, None).await?))
}
async fn leave(
    a: Authenticated,
    Extension(p): Extension<ChatState>,
    Path(id): Path<String>,
) -> Result<Json<Value>, StatusCode> {
    Ok(Json(chats(&a, p)?.leave(id.trim()).await?))
}

async fn change_access(
    a: Authenticated,
    Extension(p): Extension<ChatState>,
    Path(target): Path<String>,
    body: Result<Json<super::super::service::chat_access_changes::Command>, JsonRejection>,
) -> Result<Json<Value>, StatusCode> {
    let Json(command) = body.map_err(|_| StatusCode::BAD_REQUEST)?;
    Ok(Json(chats(&a, p)?.change_access(target.trim(), command).await?))
}
async fn blocked_page(
    a: Authenticated,
    Extension(p): Extension<ChatState>,
    Query(q): Query<PageQuery>,
) -> Result<Json<Value>, StatusCode> {
    Ok(Json(chats(&a, p)?.blocked_page(q).await?))
}
async fn contact(
    a: Authenticated,
    Extension(p): Extension<ChatState>,
    body: Result<Json<Value>, JsonRejection>,
) -> Result<Json<Value>, StatusCode> {
    let req = body.map_err(|_| StatusCode::BAD_REQUEST)?.0;
    let target = req["targetUserId"]
        .as_str()
        .ok_or(StatusCode::BAD_REQUEST)?;
    Ok(Json(chats(&a, p)?.contact(target).await?))
}
async fn by_id(
    a: Authenticated,
    Extension(p): Extension<ChatState>,
    Path(id): Path<String>,
    Query(_): Query<Identity>,
) -> Result<Json<Value>, StatusCode> {
    Ok(Json(chats(&a, p)?.by_id(&id).await?))
}
async fn header(
    a: Authenticated,
    Extension(p): Extension<ChatState>,
    Path(id): Path<String>,
    Query(q): Query<Header>,
) -> Result<Json<Value>, StatusCode> {
    Ok(Json(chats(&a, p)?.header(&id, q.known).await?))
}

use crate::domain::chat::service::chat_page::PageQuery;
async fn list(
    a: Authenticated,
    Extension(p): Extension<ChatState>,
    Query(_): Query<Identity>,
) -> Result<Json<Value>, StatusCode> {
    let mut q = PageQuery::default();
    q.limit = 100;
    Ok(Json(chats(&a, p)?.page(q).await?["items"].take()))
}
async fn page(
    a: Authenticated,
    Extension(p): Extension<ChatState>,
    Query(q): Query<PageQuery>,
) -> Result<Json<Value>, StatusCode> {
    if q.user_id.is_none() {
        return Err(StatusCode::BAD_REQUEST);
    }
    Ok(Json(chats(&a, p)?.page(q).await?))
}
async fn members(
    a: Authenticated,
    Extension(p): Extension<ChatState>,
    Path(id): Path<String>,
    Query(q): Query<PageQuery>,
) -> Result<Json<Value>, StatusCode> {
    if q.user_id.is_none() {
        return Err(StatusCode::BAD_REQUEST);
    }
    Ok(Json(chats(&a, p)?.members(&id, q).await?))
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct MessagePage {
    #[serde(rename = "userId")]
    _user_id: String,
    cursor: Option<String>,
    target_message_id: Option<String>,
    limit: Option<i32>,
}

async fn messages(
    a: Authenticated,
    Extension(p): Extension<ChatState>,
    Path(id): Path<String>,
    Query(q): Query<MessagePage>,
) -> Result<Json<Value>, StatusCode> {
    Ok(Json(
        chats(&a, p)?
            .messages(
                &id,
                q.cursor.as_deref().unwrap_or_default(),
                q.target_message_id.as_deref().unwrap_or_default(),
                q.limit.unwrap_or(20),
                true,
            )
            .await?,
    ))
}

use crate::domain::chat::MessageRequest;

#[derive(Deserialize)]
struct Subject {
    #[serde(rename = "userId")]
    user_id: Option<String>,
}

async fn send(
    a: Authenticated,
    Extension(p): Extension<ChatState>,
    Path(id): Path<String>,
    Query(subject): Query<Subject>,
    body: Result<Json<MessageRequest>, JsonRejection>,
) -> Result<Json<Value>, StatusCode> {
    let req = body.map_err(|_| StatusCode::BAD_REQUEST)?.0;
    Ok(Json(
        chats(&a, p)?
            .write_message(
                &id,
                "",
                "send",
                subject.user_id.as_deref().unwrap_or_default(),
                "",
                req,
            )
            .await?,
    ))
}

async fn mutate(
    a: Authenticated,
    Extension(p): Extension<ChatState>,
    Path((id, key, action)): Path<(String, String, String)>,
    Query(subject): Query<Subject>,
    body: Result<Json<MessageRequest>, JsonRejection>,
) -> Result<Json<Value>, StatusCode> {
    if action == "send" {
        return Err(StatusCode::NOT_FOUND);
    }
    let req = if action == "delete" {
        MessageRequest::default()
    } else {
        body.map_err(|_| StatusCode::BAD_REQUEST)?.0
    };
    Ok(Json(
        chats(&a, p)?
            .write_message(
                &id,
                &key,
                &action,
                subject.user_id.as_deref().unwrap_or_default(),
                "",
                req,
            )
            .await?,
    ))
}
