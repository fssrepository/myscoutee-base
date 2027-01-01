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
#[derive(serde::Deserialize)]
struct PageQuery {
    bucket: Option<String>,
    cursor: Option<String>,
    workspace: Option<String>,
    limit: Option<String>,
}

async fn page(inbox: Inbox, Query(query): Query<PageQuery>) -> Response {
    let limit = query.limit.filter(|s| !s.is_empty())
        .map(|s| s.parse().map_err(|_| StatusCode::BAD_REQUEST))
        .transpose()?;
    let window = Window::page_request(query.bucket, query.cursor, query.workspace, limit);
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
    use base64::{Engine, engine::general_purpose::URL_SAFE_NO_PAD};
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

    fn local(mongo: &Mongo) -> Inbox {
        Inbox {
            db: mongo.db.clone(), recipient: "owner".into(), account: false.into(), community: false,
        }
    }

    fn count(n: i64) -> Document {
        cursor("userNotifications", vec![doc!{"n":n}])
    }

    fn failed() -> Document {
        doc!{"ok":0, "code":13, "errmsg":"denied"}
    }

    fn query(raw: &str) -> Query<PageQuery> {
        Query::try_from_uri(&format!("/notifications?{raw}").parse().unwrap()).unwrap()
    }

    #[tokio::test]
    async fn invalid_page_boundaries_fail_before_storage() {
        let mongo = Mongo::new(vec![]).await;
        for param in ["bucket=invalid", "limit=abc", "cursor=%25", "cursor=_w"] {
            assert_eq!(page(local(&mongo), query(param)).await.unwrap_err(), StatusCode::BAD_REQUEST);
        }
        for raw in ["new", "all\n2026-03-01T10:00:00Z\nn", "new\nbad\nn",
            "new\n2026-03-01T10:00:00\nn", "new\n2026-03-01T10:00:00Z\n ", "new\nnow\nn\nmore"] {
            let param = format!("cursor={}", URL_SAFE_NO_PAD.encode(raw));
            assert_eq!(page(local(&mongo), query(&param)).await.unwrap_err(), StatusCode::BAD_REQUEST);
        }
        assert!(mongo.commands().is_empty());
    }

    #[tokio::test]
    async fn page_uses_the_timestamp_and_id_for_ties_and_a_global_unread_count() {
        let date = "2026-03-01T10:00:00.123456789Z";
        let mongo = Mongo::new(vec![
            count(2), count(4), cursor("userNotifications", vec![
                doc!{"_id":"0","createdDate":date}, doc!{"_id":"-","createdDate":date},
            ]),
            count(2), count(4), cursor("userNotifications", vec![doc!{"_id":"-","createdDate":date}]),
            count(0), count(0), cursor("userNotifications", vec![]),
        ]).await;
        let first = page(local(&mongo), query("bucket=ALL&workspace=main&limit=0")).await.unwrap().0;
        assert_eq!(first["total"], 2);
        assert_eq!(first["unreadCount"], 4);
        assert_eq!(first["records"].as_array().unwrap().len(), 1);
        assert_eq!(first["nextCursor"], URL_SAFE_NO_PAD.encode(format!("all\n{date}\n0")));
        let token = URL_SAFE_NO_PAD.encode(format!(" All \n{date}\n 0 "));
        let second = page(local(&mongo), query(&format!("bucket=all&workspace=w&limit=99&cursor={token}="))).await.unwrap().0;
        assert!(second["nextCursor"].is_null());
        assert_eq!(second["records"][0]["id"], "-");
        let _ = page(local(&mongo), query("limit=")).await.unwrap();
        let commands = mongo.commands();
        let first_query = commands[2].get_document("filter").unwrap();
        assert!(first_query.is_null("payload.workspaceGroupId"));
        assert!(!first_query.contains_key("readAtIso"));
        assert_eq!(commands[2].get_i64("limit").unwrap(), 2);
        let filter = commands[5].get_document("filter").unwrap();
        assert_eq!(filter.get_str("recipientUserId").unwrap(), "owner");
        assert_eq!(filter.get_str("payload.workspaceGroupId").unwrap(), "w");
        assert_eq!(filter.get_array("$or").unwrap()[1].as_document().unwrap(),
            &doc!{"createdDate":date,"_id":{"$lt":"0"}});
        assert_eq!(commands[5].get_i64("limit").unwrap(), 51);
        assert_eq!(commands[8].get_i64("limit").unwrap(), 21);
        assert!(commands[8].get_document("filter").unwrap().is_null("readAtIso"));
    }

    #[tokio::test]
    async fn read_updates_the_counter_only_once_and_prefers_the_first_available_image() {
        let row = doc!{"_id":"n", "recipientUserId":"owner", "senderUserId":"sender",
            "sourceType":"community", "readAtIso":" now ", "revision":4_000_000_000_i64,
            "payload":{"senderName":" old ", "senderAvatarUrl":" /old ", "communityAttention":"members"}};
        let mongo = Mongo::new(vec![
            doc!{"ok":1,"value":&row}, doc!{"ok":1,"n":1,"nModified":1}, count(i64::MAX),
            cursor("users", vec![doc!{"userId":"sender", "name":" Ada ", "images":[" ", " /photo "]}]),
            doc!{"ok":1,"value":null}, cursor("userNotifications", vec![row]), count(4),
            cursor("users", vec![]),
        ]).await;
        for (delta, name, image, unread) in [(-1, "Ada", "/photo", i32::MAX), (0, "old", "/old", 4)] {
            let mut inbox = local(&mongo);
            inbox.community = true;
            let response = read(inbox, Path(" n ".into())).await.unwrap().0;
            assert_eq!(response["communityActivityDelta"], delta);
            assert_eq!(response["unreadCount"], unread);
            let record = &response["notification"];
            assert_eq!(record["senderName"], name);
            assert_eq!(record["senderAvatarUrl"], image);
            assert_eq!(record["readAtIso"], "now");
            assert_eq!(record["revision"], 4_000_000_000_i64);
            assert_eq!(record["occurrenceCount"], 1);
        }
        let commands = mongo.commands();
        let visible = doc!{"_id":"n", "recipientUserId":"owner", "hiddenByBlock":{"$ne":true}};
        assert_eq!(commands[5].get_document("filter").unwrap(), &visible);
        let mut unread = visible;
        unread.insert("readAtIso", mongodb::bson::Bson::Null);
        for n in [0, 4] {
            assert_eq!(commands[n].get_document("query").unwrap(), &unread);
            assert!(commands[n].get_bool("new").unwrap());
        }
        let update = commands[1].get_array("updates").unwrap()[0].as_document().unwrap();
        assert_eq!(update.get_document("q").unwrap(), &doc!{"userId":"owner"});
        assert_eq!(update.get_document("u").unwrap(), &doc!{"$inc":{"activities.notifications":-1}});
    }

    #[tokio::test]
    async fn read_stops_on_missing_or_failed_storage_without_repeating_the_counter() {
        let row = doc!{"_id":"n","senderUserId":"sender"};
        let empty = doc!{"ok":1,"value":null};
        let saved = doc!{"ok":1,"value":&row};
        let found = cursor("userNotifications", vec![row]);
        let unavailable = StatusCode::SERVICE_UNAVAILABLE;
        for (id, status, replies) in [
            (" ", StatusCode::BAD_REQUEST, vec![]),
            ("n", StatusCode::NOT_FOUND, vec![empty.clone(), cursor("userNotifications", vec![])]),
            ("n", unavailable, vec![failed()]),
            ("n", unavailable, vec![saved, failed()]),
            ("n", unavailable, vec![empty.clone(), failed()]),
            ("n", unavailable, vec![empty.clone(), found.clone(), failed()]),
            ("n", unavailable, vec![empty, found, count(2), failed()]),
        ] {
            let size = replies.len();
            let mongo = Mongo::new(replies).await;
            assert_eq!(read(local(&mongo), Path(id.into())).await.unwrap_err(), status);
            assert_eq!(mongo.commands().len(), size);
        }
        let mongo = Mongo::new(vec![doc!{"ok":1,"value":{"_id":"a"}}, doc!{"ok":1,"n":1,"nModified":1}, count(0)]).await;
        let result = read(local(&mongo), Path("a".into())).await.unwrap().0;
        assert!(result.get("communityActivityDelta").is_none());
        assert_eq!(result["notification"]["senderName"], Value::Null);
        assert_eq!(mongo.commands().len(), 3);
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
            let result = preferences(local(&mongo), Json::from_bytes(raw.as_bytes())).await;
            assert_eq!(result.unwrap_err(), StatusCode::BAD_REQUEST);
        }
        assert_eq!(mongo.commands().len(), 7);
    }

    #[tokio::test]
    async fn preferences_only_change_the_authenticated_account_and_report_storage_failure() {
        let profile = cursor("users", vec![doc!{"userId":"owner","notificationPreferences":{"muted":true}}]);
        let (mongo, state) = setup(vec![
            profile.clone(), cursor("userSessionStates", vec![]), doc!{"ok":1, "n":1, "nModified":1},
            profile, cursor("userSessionStates", vec![]), failed(),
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
