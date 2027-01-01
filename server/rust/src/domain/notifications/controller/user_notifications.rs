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
async fn preferences(inbox: Inbox, body: Result<Json<Value>, JsonRejection>) -> Response {
    let muted = body.as_ref().map_err(|_| StatusCode::BAD_REQUEST)?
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
    client: Arc<crate::common::transport::Client>,
) -> Router {
    build(State {
        login,
        community,
        client: Some(client),
    })
}
fn build(state: State) -> Router {
    Router::new()
        .route("/notifications", get(page))
        .route("/notifications/sync", post(sync))
        .route("/notifications/{id}/read", post(read))
        .route("/notifications/preferences", put(preferences))
        .with_state(state)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::{
        common::{bootstrap::Databases, redis::Client},
        mongo_test::{Mongo, cursor},
    };
    use mongodb::bson::{Document, doc};
    use serde_json::json;

    async fn setup(replies: Vec<Document>) -> (Mongo, State) {
        let mut responses = vec![
            cursor("deploymentConfigurations", vec![]),
            cursor("appSettings", vec![]),
        ];
        responses.extend(replies);
        let mongo = Mongo::new(responses).await;
        let db = Databases {
            real: mongo.db.clone(), demo: mongo.db.clone(), shared: true,
            changes: Default::default(), demo_changes: Default::default(),
            redis: Client::new("127.0.0.1:0").unwrap(),
        };
        let login = Arc::new(AccountLogin::start(&db).await.unwrap());
        let state = State {
            login, community: false,
            #[cfg(feature = "transport")]
            client: None,
        };
        (mongo, state)
    }

    async fn owner(state: &State) -> Result<Inbox, StatusCode> {
        let (mut parts, _) = axum::http::Request::builder()
            .uri("/notifications/preferences?userId=other")
            .header("X-App-Session-Kind", "demo")
            .header("X-Demo-User-Id", "owner")
            .body(()).unwrap().into_parts();
        Inbox::from_request_parts(&mut parts, state).await
    }

    #[tokio::test]
    async fn preferences_require_a_profile_and_a_boolean_before_writing() {
        let (mongo, state) = setup(vec![
            cursor("users", vec![]), cursor("users", vec![]), cursor("userSessionStates", vec![]),
            cursor("users", vec![doc!{"userId":" "}]), cursor("userSessionStates", vec![]),
        ]).await;
        drop(routes(state.login.clone(), false));
        for _ in 0..2 {
            assert!(matches!(owner(&state).await, Err(StatusCode::UNAUTHORIZED)));
        }
        for raw in ["{", "{}", r#"{"muted":"false"}"#, r#"{"muted":true} {}"#] {
            let inbox = Inbox {
                db: mongo.db.clone(), recipient: "owner".into(), account: false.into(), community: false,
            };
            let result = preferences(inbox, Json::from_bytes(raw.as_bytes())).await;
            assert_eq!(result.unwrap_err(), StatusCode::BAD_REQUEST);
        }
        assert_eq!(mongo.commands().len(), 7);
    }

    #[tokio::test]
    async fn preferences_only_change_the_authenticated_account_and_report_storage_failure() {
        let profile = cursor("users", vec![doc!{"userId":"owner","notificationPreferences":{"muted":true}}]);
        let (mongo, state) = setup(vec![
            profile.clone(), cursor("userSessionStates", vec![]), doc!{"ok":1, "n":1, "nModified":1},
            profile, cursor("userSessionStates", vec![]), doc!{"ok":0, "code":13, "errmsg":"denied"},
        ]).await;
        let body = || Json::from_bytes(br#"{"userId":"other","muted":false}"#);
        let saved = preferences(owner(&state).await.unwrap(), body()).await.unwrap();
        assert_eq!(saved.0, json!({"muted":false}));
        let failed = preferences(owner(&state).await.unwrap(), body()).await;
        assert_eq!(failed.unwrap_err(), StatusCode::SERVICE_UNAVAILABLE);
        let commands = mongo.commands();
        assert_eq!(commands.len(), 8);
        for command in commands.iter().skip(4).step_by(3) {
            assert_eq!(command.get_str("update").unwrap(), "users");
            let update = command.get_array("updates").unwrap()[0].as_document().unwrap();
            assert_eq!(update.get_document("q").unwrap(), &doc!{"userId":"owner"});
            assert_eq!(update.get_document("u").unwrap(), &doc!{"$set":{"notificationPreferences.muted":false}});
        }
    }
}
