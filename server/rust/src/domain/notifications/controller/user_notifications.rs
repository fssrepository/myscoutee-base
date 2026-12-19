use crate::domain::{
    accounts::{AccountLogin, auth::Authenticated},
    notifications::service::user_notification::{Inbox, Window},
};
use axum::{
    Json, Router,
    extract::{FromRequestParts, Path, Query, rejection::JsonRejection},
    http::{StatusCode, request::Parts},
    routing::{get, post, put},
};
use serde_json::Value;
use std::sync::Arc;

#[derive(Clone)]
struct State {
    login: Arc<AccountLogin>,
    community: bool,
    #[cfg(feature = "transport")]
    client: Option<Arc<crate::common::transport::Client>>,
}

impl FromRequestParts<State> for Inbox {
    type Rejection = StatusCode;
    async fn from_request_parts(parts: &mut Parts, state: &State) -> Result<Self, StatusCode> {
        let a = Authenticated::from_request_parts(parts, &state.login).await?;
        let p = &a.principal;
        let u = p.user.as_ref().ok_or(StatusCode::UNAUTHORIZED)?;
        let recipient = u.get_str("userId").unwrap_or_default().trim();
        if recipient.is_empty() {
            return Err(StatusCode::UNAUTHORIZED);
        }
        let muted = u
            .get_document("notificationPreferences")
            .and_then(|d| d.get_bool("muted"))
            .unwrap_or_default();
        let account = muted.into();
        #[cfg(feature = "transport")]
        let account = if let Some(client) = &state.client {
            crate::domain::notifications::service::user_notification::InboxAccount::Remote {
                client: client.clone(),
                demo: a.demo,
            }
        } else {
            account
        };
        Ok(Inbox {
            db: a.db,
            recipient: recipient.into(),
            account,
            community: state.community,
        })
    }
}
type Response = Result<Json<Value>, StatusCode>;
async fn page(inbox: Inbox, Query(window): Query<Window>) -> Response {
    inbox.page(window).await.map(Json)
}
async fn sync(inbox: Inbox, body: Result<Json<Window>, JsonRejection>) -> Response {
    inbox
        .sync(body.map_err(|_| StatusCode::BAD_REQUEST)?.0)
        .await
        .map(Json)
}
async fn read(inbox: Inbox, Path(id): Path<String>) -> Response {
    inbox.read(&id).await.map(Json)
}
async fn preferences(inbox: Inbox, Json(body): Json<Value>) -> Response {
    let muted = body
        .get("muted")
        .and_then(Value::as_bool)
        .ok_or(StatusCode::BAD_REQUEST)?;
    inbox.set_muted(muted).await.map(Json)
}

pub fn routes(login: Arc<AccountLogin>, community: bool) -> Router {
    build(State {
        login,
        community,
        #[cfg(feature = "transport")]
        client: None,
    })
}
#[cfg(feature = "transport")]
pub fn remote_routes(
    login: Arc<AccountLogin>,
    community: bool,
) -> Result<Router, crate::common::bootstrap::Error> {
    let client =
        crate::domain::accounts::transport::account_notifications::NOTIFICATIONS.client()?;
    Ok(build(State {
        login,
        community,
        client: Some(client),
    }))
}
fn build(state: State) -> Router {
    Router::new()
        .route("/notifications", get(page))
        .route("/notifications/sync", post(sync))
        .route("/notifications/{id}/read", post(read))
        .route("/notifications/preferences", put(preferences))
        .with_state(state)
}
