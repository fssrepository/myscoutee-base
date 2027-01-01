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
async fn sync(inbox: Inbox, body: Result<Json<Value>, JsonRejection>) -> Response {
    let bad = StatusCode::BAD_REQUEST;
    let Json(input) = body.map_err(|_| bad)?;
    // Serde also accepts positional arrays for structs. These fields require named keys.
    if input.is_array() || input["loadedTail"].is_array()
        || input["knownItems"].as_array().is_some_and(|items| items.iter().any(Value::is_array))
    {
        return Err(bad);
    }
    let window = serde_json::from_value::<Option<Window>>(input).map_err(|_| bad)?.unwrap_or_default();
    inbox.sync(window).await.map(Json)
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
    async fn sync_validates_items_and_counts_only_nonblank_ids() {
        let mongo = Mongo::new(vec![]).await;
        for raw in ["{", "{} {}", "[]", "4", r#"{"limit":"1"}"#, r#"{"workspace":false}"#,
            r#"{"bucket":"bad"}"#, r#"{"loadedTail":[]}"#, r#"{"loadedTail":{"id":1}}"#,
            r#"{"knownItems":[[]]}"#, r#"{"knownItems":[{"revision":"1"}]}"#] {
            let result = sync(local(&mongo), Json::from_bytes(raw.as_bytes())).await;
            assert_eq!(result.unwrap_err(), StatusCode::BAD_REQUEST);
        }
        let mut items = vec![json!({"id":"0"}); 501];
        assert_eq!(sync(local(&mongo), Ok(Json(json!({"knownItems":items})))).await.unwrap_err(), StatusCode::BAD_REQUEST);
        assert!(mongo.commands().is_empty());

        items[500] = Value::Null;
        items.push(json!({"id":" "}));
        let mongo = Mongo::new(vec![
            cursor("userNotifications", vec![]), cursor("userNotifications", vec![]), count(0), count(0),
            cursor("userNotifications", vec![]), count(0), count(0),
        ]).await;
        let result = sync(local(&mongo), Ok(Json(json!({"knownItems":items})))).await.unwrap().0;
        assert_eq!(result["removedIds"], json!(["0"]));
        let result = sync(local(&mongo), Ok(Json(Value::Null))).await.unwrap().0;
        assert_eq!(result["upserts"], json!([]));
        let commands = mongo.commands();
        assert_eq!(commands[1].get_i64("limit").unwrap(), 500);
        assert_eq!(commands[4].get_i64("limit").unwrap(), 20);
    }

    #[tokio::test]
    async fn sync_returns_changes_in_requested_order_and_removes_read_and_moved_items() {
        let date = "2026-03-01T10:00:00Z";
        let row = |id: &str, revision: i64, group: &str| {
            doc!{"_id":id, "revision":revision, "payload":{"workspaceGroupId":group}}
        };
        let mut read = row("read", 1, "g");
        read.insert("readAtIso", date);
        let mut main = row("read", 2, "");
        main.insert("readAtIso", date);
        let mongo = Mongo::new(vec![
            cursor("userNotifications", vec![row("later",3,"g"), row("same",4_000_000_000,"g"),
                row("other",2,"h"), read, row("edited",2,"g")]),
            cursor("userNotifications", vec![row("new",1,"g"), row("edited",4,"g")]),
            count(3), count(3),
            cursor("userNotifications", vec![main, row("moved",2,"g")]),
            cursor("userNotifications", vec![]), count(1), count(0),
        ]).await;
        let mut known = [" edited ", "later", "0", "other", "read", "edited", " "]
            .map(|id| json!({"id":id})).to_vec();
        known.push(json!({"id":"same","revision":4_000_000_000_i64}));
        let input = json!({"workspace":"g","knownItems":known,"loadedTail":{"id":"0","createdAtIso":date}});
        let result = sync(local(&mongo), Ok(Json(input))).await.unwrap().0;
        assert_eq!(result["removedIds"], json!(["0","other","read"]));
        let changes: Vec<_> = result["upserts"].as_array().unwrap().iter()
            .map(|r| json!([r["id"],r["revision"]])).collect();
        assert_eq!(json!(changes), json!([["edited",4],["later",3],["new",1]]));
        let input = json!({"workspace":"main","bucket":"all","knownItems":[{"id":"read"},{"id":"moved"}]});
        let main = sync(local(&mongo), Ok(Json(input))).await.unwrap().0;
        assert_eq!(main["removedIds"], json!(["moved"]));
        assert_eq!(main["upserts"][0]["id"], "read");
        let commands = mongo.commands();
        assert_eq!(commands[0].get_document("filter").unwrap(), &doc!{
            "hiddenByBlock":{"$ne":true}, "recipientUserId":"owner",
            "_id":{"$in":["edited","later","0","other","read","same"]}});
        assert_eq!(commands[1].get_i64("limit").unwrap(), 27);
        let filter = commands[1].get_document("filter").unwrap();
        assert_eq!(filter.get_array("$or").unwrap()[1].as_document().unwrap(),
            &doc!{"createdDate":date,"_id":{"$gte":"0"}});
    }

    #[tokio::test]
    async fn page_and_sync_stop_on_each_storage_failure() {
        for (is_sync, replies) in [
            (false, vec![count(1), count(1), cursor("userNotifications", vec![])]),
            (true, vec![cursor("userNotifications", vec![]), cursor("userNotifications", vec![]), count(1), count(1)]),
        ] {
            for n in 0..replies.len() {
                let mut script = replies[..n].to_vec();
                script.push(failed());
                let mongo = Mongo::new(script).await;
                let result = if is_sync {
                    sync(local(&mongo), Ok(Json(json!({"knownItems":[{"id":"saved"}]})))).await
                } else {
                    page(local(&mongo), query("")).await
                };
                assert_eq!(result.unwrap_err(), StatusCode::SERVICE_UNAVAILABLE);
                assert_eq!(mongo.commands().len(), n + 1);
            }
        }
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
