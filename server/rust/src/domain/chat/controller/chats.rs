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
fn optional_number<'de, T, D>(input: D) -> Result<Option<T>, D::Error>
where
    T: std::str::FromStr,
    T::Err: std::fmt::Display,
    D: serde::Deserializer<'de>,
{
    let raw = String::deserialize(input)?;
    if raw.is_empty() { return Ok(None); }
    raw.parse().map(Some).map_err(serde::de::Error::custom)
}

#[derive(Deserialize)]
struct Header {
    #[serde(rename = "userId")]
    _user_id: String,
    #[serde(default, rename = "knownRevision", deserialize_with = "optional_number")]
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
    #[serde(default, deserialize_with = "optional_number")]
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

// Flattening requires named fields. A positional JSON array must not mutate a message.
#[derive(Deserialize)]
struct MessageBody {
    #[serde(flatten)]
    request: MessageRequest,
}

fn message_request(body: Result<Json<Option<MessageBody>>, JsonRejection>) -> Result<MessageRequest, StatusCode> {
    Ok(body.map_err(|_| StatusCode::BAD_REQUEST)?.0.map(|input| input.request).unwrap_or_default())
}

async fn send(
    a: Authenticated,
    Extension(p): Extension<ChatState>,
    Path(id): Path<String>,
    Query(subject): Query<Subject>,
    body: Result<Json<Option<MessageBody>>, JsonRejection>,
) -> Result<Json<Value>, StatusCode> {
    let req = message_request(body)?;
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
    body: Result<Json<Option<MessageBody>>, JsonRejection>,
) -> Result<Json<Value>, StatusCode> {
    if action == "send" {
        return Err(StatusCode::NOT_FOUND);
    }
    let req = if action == "delete" {
        MessageRequest::default()
    } else {
        message_request(body)?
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

#[cfg(test)]
mod tests {
    use super::*;
    use crate::{
        common::bootstrap::Databases,
        mongo_test::{Mongo, cursor},
    };
    use mongodb::bson::doc;
    use serde_json::json;

    use super::super::test_support::actor;

    fn state() -> Extension<ChatState> {
        Extension(ChatState::for_test())
    }

    fn query<T: serde::de::DeserializeOwned>(raw: &str) -> Query<T> {
        Query::try_from_uri(&format!("/?{raw}").parse().unwrap()).unwrap()
    }

    #[tokio::test]
    async fn routes_share_the_registry_and_reject_missing_principals() {
        let mongo = Mongo::new(vec![
            cursor("deploymentConfigurations", vec![]), cursor("appSettings", vec![]),
        ]).await;
        let mut a = actor(&mongo, "me");
        let db = Databases {
            real: a.db.clone(), demo: a.db.clone(), shared: true,
            changes: Default::default(), demo_changes: Default::default(), redis: a.redis.clone(),
        };
        let login = Arc::new(AccountLogin::start(&db).await.unwrap());
        #[cfg(feature = "transport")]
        {
            use crate::common::transport::Client;
            let timeout = std::time::Duration::from_secs(1);
            let inbox = Arc::new(Client::new("http://127.0.0.1:0", "x".repeat(43), true, timeout, timeout).unwrap());
            let client = ChatState::client(&login, Default::default()).with_inbox(inbox.clone());
            assert!(!client.connected(false, "r", "me"));
            let selected = chats(&a, client).unwrap();
            assert!(Arc::ptr_eq(selected.inbox_client.as_ref().unwrap(), &inbox));
        }
        // Drop the router before yielding to its background tasks.
        let state = ChatState::new(&login, Default::default());
        let router = routes(login.clone(), state.clone()).merge(super::super::chat_devices::routes(login));
        assert!(!state.connected(false, "r", "me"));
        let (_socket, _rx) = chats(&a, state.clone()).unwrap().sessions.register(false, "r", "me");
        assert!(state.connected(false, "r", "me"));
        assert!(!state.connected(true, "r", "me"));
        a.principal.user = None;
        assert!(matches!(chats(&a, state), Err(StatusCode::UNAUTHORIZED)));
        drop(router);
        assert_eq!(mongo.commands().len(), 2);
    }

    #[tokio::test]
    async fn get_routes_use_the_session_identity_and_keep_archived_and_missing_rooms_private() {
        let empty = || cursor("chats", vec![]);
        let room = || cursor("chats", vec![doc! {"id":"r","ownerUserId":"me","revision":3}]);
        let mongo = Mongo::new(vec![
            cursor("chatAccess", vec![]), empty(), empty(), room(), room(), room(), empty(), empty(),
        ]).await;
        let me = || actor(&mongo, "me");
        let path = || Path("r".into());
        let snapshot = access_snapshot(me(), state()).await.unwrap().0;
        assert_eq!(snapshot["records"], json!([]));
        assert_eq!(blocked_page(me(), state(), query("")).await.unwrap().0["total"], 0);
        assert_eq!(list(me(), state(), query("userId=other")).await.unwrap().0, json!([]));
        assert_eq!(page(me(), state(), query("userId=other&limit=8")).await.unwrap().0["items"], json!([]));
        assert_eq!(by_id(me(), state(), path(), query("userId=other")).await.unwrap().0["id"], "r");
        let sync = header(me(), state(), path(), query("userId=other&knownRevision=3")).await.unwrap().0;
        assert_eq!(sync["changed"], false);
        assert_eq!(members(me(), state(), path(), query("userId=other&pendingOnly=1")).await.unwrap().0["total"], 0);
        assert_eq!(messages(me(), state(), path(), query("userId=other&limit=")).await.unwrap_err(), StatusCode::NOT_FOUND);
        let sent = mongo.commands();
        assert_eq!(sent[7].get_document("filter").unwrap(), &doc! {
            "id":"r","ownerUserId":"me","archivedAtIso":{"$ne":null}
        });
        for (index, limit) in [(1, 100), (2, 8)] {
            assert_eq!(sent[index].get_document("filter").unwrap().get_str("ownerUserId").unwrap(), "me");
            assert_eq!(sent[index].get_i64("limit").unwrap(), limit);
        }
    }

    #[tokio::test]
    async fn invalid_paging_bodies_and_actions_stop_before_database_access() {
        let mongo = Mongo::new(vec![]).await;
        let me = || actor(&mongo, "me");
        let room = || Path("r".into());
        let path = |action: &str| Path(("r".into(), "m".into(), action.to_owned()));
        let bad = StatusCode::BAD_REQUEST;
        assert_eq!(page(me(), state(), query("limit=5")).await.unwrap_err(), bad);
        assert_eq!(members(me(), state(), room(), query("")).await.unwrap_err(), bad);
        assert!(Query::<MessagePage>::try_from_uri(&"/?userId=x&limit=2147483648".parse().unwrap()).is_err());
        assert!(Query::<Header>::try_from_uri(&"/?userId=x&knownRevision=x".parse().unwrap()).is_err());
        assert_eq!(query::<Header>("userId=x&knownRevision=").0.known, None);
        assert_eq!(query::<Header>("userId=x&knownRevision=9223372036854775807").0.known, Some(i64::MAX));
        assert_eq!(change_access(me(), state(), room(), Json::from_bytes(b"{")).await.unwrap_err(), bad);
        assert_eq!(change_access(me(), state(), Path(" me ".into()), Json::from_bytes(b"{}")).await.unwrap_err(), StatusCode::NOT_FOUND);
        assert_eq!(leave(actor(&mongo, "anonymousUser"), state(), room()).await.unwrap_err(), StatusCode::UNAUTHORIZED);
        for body in ["{", "{}", r#"{"targetUserId":"me"}"#, r#"{"targetUserId":"other"} {}"#] {
            assert_eq!(contact(me(), state(), Json::from_bytes(body.as_bytes())).await.unwrap_err(), bad);
        }
        for body in ["{", "{}", r#"{"text":"ok"} {}"#] {
            assert_eq!(send(me(), state(), room(), query(""), Json::from_bytes(body.as_bytes())).await.unwrap_err(), bad);
        }
        for (action, body, expected) in [
            ("send", "{", StatusCode::NOT_FOUND), ("unknown", "{}", StatusCode::NOT_FOUND),
            ("edit", "{", bad), ("edit", "{}", bad),
            ("pin", "[]", bad), ("pin", r#"["text",true]"#, bad),
            ("pin", r#"{"pinned":"false"}"#, bad), ("pin", r#"{"pinned":1}"#, bad),
            ("pin", r#"{"emoji":false}"#, bad), ("pin", r#"{"text":7}"#, bad),
        ] {
            assert_eq!(mutate(me(), state(), path(action), query(""), Json::from_bytes(body.as_bytes())).await.unwrap_err(), expected);
        }
        assert!(mongo.commands().is_empty());
    }

    #[test]
    fn only_a_boolean_true_pins_the_message() {
        for (body, pinned) in [
            ("null", false), ("{}", false), (r#"{"pinned":null}"#, false),
            (r#"{"pinned":false}"#, false), (r#"{"pinned":true}"#, true),
        ] {
            let req = message_request(Json::from_bytes(body.as_bytes())).unwrap();
            assert_eq!(req.pinned, pinned);
        }
    }

    #[tokio::test]
    async fn delete_ignores_the_body_and_missing_write_access_is_forbidden() {
        let mongo = Mongo::new(vec![cursor("chats", vec![]), cursor("chats", vec![])]).await;
        let path = Path(("r".into(), "m".into(), "delete".into()));
        let result = mutate(actor(&mongo, "me"), state(), path, query("userId=me"), Json::from_bytes(b"{")).await;
        assert_eq!(result.unwrap_err(), StatusCode::FORBIDDEN);
        let result = send(actor(&mongo, "me"), state(), Path("r".into()), query("userId=me"),
            Json::from_bytes(br#"{"text":"hello"}"#)).await;
        assert_eq!(result.unwrap_err(), StatusCode::FORBIDDEN);
        assert_eq!(mongo.commands().len(), 2);
    }
}

#[cfg(test)]
impl ChatState {
    pub(crate) fn for_test() -> Self {
        Self {
            #[cfg(feature = "transport")]
            inbox: None,
            presentation: Default::default(),
            notifications: Default::default(),
            sessions: Arc::default(),
            config: Arc::new(crate::domain::platform::Runtime::load()),
        }
    }
}
