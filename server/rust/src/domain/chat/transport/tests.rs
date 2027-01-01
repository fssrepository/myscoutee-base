use super::*;
use crate::common::transport::{Client, MODE_HEADER};
use axum::{
    Json, Router,
    extract::Query,
    http::{HeaderMap, StatusCode},
    routing::get,
};
use serde_json::json;
use std::time::Duration;

pub(in crate::domain::chat) async fn serve(app: Router) -> (Client, tokio::task::JoinHandle<()>) {
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let address = listener.local_addr().unwrap();
    let owner = tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
    let timeout = Duration::from_secs(2);
    let client = Client::new(&format!("http://{address}"), "x".repeat(43), true, timeout, timeout).unwrap();
    (client, owner)
}

type Params = Query<BTreeMap<String, String>>;

#[tokio::test]
async fn directory_encodes_owner_and_chat_and_keeps_demo_mode() {
    let app = Router::new()
        .route(ENTRY, get(|headers: HeaderMap, Query(p): Params| async move {
            assert_eq!(headers[MODE_HEADER], "DEMO");
            Json(json!({"ownerId":p["ownerId"],"chatId":p["chatId"],"unread":2}))
        }))
        .route(ENTRIES, get(|Query(p): Params| async move {
            Json(json!([{"chatId":p["chatId"],"ownerId":"one"},{"ownerId":"two"}]))
        }))
        .route(UNREAD, get(|Query(p): Params| async move {
            Json(json!({"version":p["ownerId"]}))
        }))
        .route(COUNTS, get(|Query(p): Params| async move {
            Json(BTreeMap::from([(p["baseGroupId"].clone(), 2)]))
        }));
    let (client, server) = serve(app).await;
    let remote = client.for_mode(true);
    let (owner, chat, group) = ("owner +/&", "chat?é", "group#a");
    let row = find_by_owner(&remote, Some(owner), Some(chat)).await.unwrap().unwrap();
    assert_eq!(row.owner_id, owner);
    assert_eq!(row.chat_id, chat);
    assert_eq!(row.unread, Some(2));
    let rows = find_by_chat(&remote, Some(chat)).await.unwrap();
    assert_eq!(rows.len(), 2);
    assert_eq!(rows[0].chat_id, chat);
    assert_eq!(rows[1].owner_id, "two");
    assert_eq!(unread_version(&remote, Some(owner)).await.unwrap(), owner);
    assert_eq!(support_case_counts(&remote, Some(group)).await.unwrap()[group], 2);
    server.abort();
}

#[tokio::test]
async fn only_an_explicit_missing_entry_is_an_empty_result() {
    let app = Router::new()
        .route(ENTRY, get(|Query(p): Params| async move {
            match p.get("ownerId").map(String::as_str) {
                Some("missing") => (StatusCode::NOT_FOUND, Json(json!({"code":"NOT_FOUND"}))),
                Some("other") => (StatusCode::NOT_FOUND, Json(json!({"code":"OTHER"}))),
                Some("failure") => (StatusCode::SERVICE_UNAVAILABLE, Json(json!({"code":"NOT_FOUND"}))),
                _ => (StatusCode::OK, Json(json!(null))),
            }
        }))
        .route(ENTRIES, get(|| async { Json(json!([null])) }))
        .route(COUNTS, get(|Query(p): Params| async move {
            Json(if p.is_empty() { json!({"open":-1}) } else { json!({"open":null}) })
        }));
    let (client, server) = serve(app).await;
    let remote = client.for_mode(false);
    assert!(find_by_owner(&remote, Some("missing"), None).await.unwrap().is_none());
    for id in [Some("failure"), Some("other"), None] {
        assert!(find_by_owner(&remote, id, None).await.is_err());
    }
    assert!(find_by_chat(&remote, None).await.is_err());
    for group in [None, Some("group")] {
        assert!(support_case_counts(&remote, group).await.is_err());
    }
    let long = "🌍".repeat(257);
    for failure in [
        find_by_owner(&remote, Some(&long), None).await.err(),
        find_by_chat(&remote, Some(&long)).await.err(),
        unread_version(&remote, Some(&long)).await.err(),
        support_case_counts(&remote, Some(&long)).await.err(),
    ] {
        assert_eq!(failure.unwrap().to_string(), "internal read parameter too long");
    }
    server.abort();
}

#[tokio::test]
async fn privacy_routes_purge_only_the_selected_database() {
    use crate::{
        common::bootstrap::Databases,
        domain::{accounts::AccountLogin, chat::controller::chat_devices},
        mongo_test::{Mongo, cursor},
    };
    use mongodb::bson::doc;
    use std::sync::Arc;

    // Bindings read the environment at startup. Keep this configuration local to the test.
    if std::env::var_os("MSC_TEST_CHAT_BINDINGS").is_none() {
        let status = std::process::Command::new(std::env::current_exe().unwrap())
            .args(["--exact", std::thread::current().name().unwrap()])
            .env("MSC_TEST_CHAT_BINDINGS", "1")
            .env("MYSCOUTEE_REMOTE_CHAT_PRIVACY_COMMAND_TOKEN", "x".repeat(43))
            .env("MYSCOUTEE_REMOTE_ACCOUNT_DEVICES_COMMAND_TOKEN", "y".repeat(43))
            .env("MYSCOUTEE_REMOTE_ACCOUNT_DEVICES_URL", "http://127.0.0.1:0")
            .env("MYSCOUTEE_REMOTE_ACCOUNT_DEVICES_ALLOW_INSECURE_HTTP", "true")
            .env("MEDIA_ENABLED", "true")
            .env("MEDIA_OBJECT_STORE_ENDPOINT", "http://127.0.0.1:0")
            .env("MEDIA_OBJECT_STORE_ACCESS_KEY", "mock")
            .env("MEDIA_OBJECT_STORE_SECRET_KEY", "mock")
            .status().unwrap();
        assert!(status.success());
        return;
    }
    let empty = doc!{"ok":1,"values":[]};
    let real = Mongo::new(vec![
        cursor("deploymentConfigurations", vec![]), cursor("appSettings", vec![]),
    ]).await;
    let demo = Mongo::new(vec![empty.clone(), empty]).await;
    let db = Databases {
        real: real.db.clone(), demo: demo.db.clone(), shared: true,
        changes: Default::default(), demo_changes: Default::default(),
        redis: crate::common::redis::Client::new("127.0.0.1:0").unwrap(),
    };
    let login = Arc::new(AccountLogin::start(&db).await.unwrap());
    let app = chat_privacy::routes(&db).unwrap().merge(chat_devices::remote_routes(login).unwrap());
    let (client, server) = serve(app).await;
    chat_privacy::PURGE_USER_CHAT_ACTIVITY.run(client.for_mode(true), None, "selected").await.unwrap();
    let calls = demo.commands();
    assert_eq!(calls[0].get_str("distinct"), Ok("chats"));
    assert_eq!(calls[1].get_str("distinct"), Ok("chatMessages"));
    assert!(calls.iter().all(|c| c.get_document("query").unwrap().to_string().contains("selected")));
    assert_eq!(real.commands().len(), 2);
    server.abort();
}
