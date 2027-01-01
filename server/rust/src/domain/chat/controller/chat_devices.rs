use crate::domain::accounts::{
    AccountDevices, AccountLogin, Devices, HUAWEI_PLATFORM, IOS_PLATFORM, PushDestination,
    auth::Authenticated, query,
};
#[cfg(feature = "transport")]
use crate::{
    common::{bootstrap::Error, transport::Client},
    domain::accounts::transport::account_devices::{ACCOUNT_DEVICES, ParentProof, RemoteDevices},
};
use axum::{
    Router,
    body::Bytes,
    http::{Method, StatusCode, Uri},
    routing::post,
};
use serde::Deserialize;
use std::sync::Arc;

#[derive(Default, Deserialize)]
#[serde(default, rename_all = "camelCase")]
struct Request {
    device_id: Option<String>,
    platform: Option<String>,
    firebase_token: Option<String>,
    huawei_token: Option<String>,
    notifications_enabled: Option<bool>,
}
async fn change(a: Authenticated, uri: Uri, method: Method, body: Bytes) -> Result<(), StatusCode> {
    update(&a, &Devices(&a.db), uri, method, body).await
}

#[cfg(feature = "transport")]
async fn remote(
    a: Authenticated,
    uri: Uri,
    method: Method,
    axum::Extension(client): axum::Extension<Arc<Client>>,
    proof: Option<axum::Extension<ParentProof>>,
    body: Bytes,
) -> Result<(), StatusCode> {
    let axum::Extension(parent) = proof.ok_or(StatusCode::FORBIDDEN)?;
    update(
        &a,
        &RemoteDevices {
            owner: &client,
            parent: &parent,
            demo: a.demo,
        },
        uri,
        method,
        body,
    )
    .await
}

async fn update(
    a: &Authenticated,
    devices: &impl AccountDevices,
    uri: Uri,
    method: Method,
    body: Bytes,
) -> Result<(), StatusCode> {
    let p = &a.principal;
    let remove = method == Method::DELETE;
    let req = if remove && body.is_empty() {
        Request {
            device_id: query(&uri, "deviceId"),
            firebase_token: query(&uri, "firebaseToken"),
            ..Default::default()
        }
    } else {
        // Serde also accepts positional arrays for structs. Device fields must be named.
        if body.trim_ascii_start().starts_with(b"[") {
            return Err(StatusCode::BAD_REQUEST);
        }
        serde_json::from_slice::<Option<Request>>(&body)
            .map_err(|_| StatusCode::BAD_REQUEST)?
            .unwrap_or_default()
    };
    let dest = PushDestination::new(
        req.firebase_token.as_deref().unwrap_or_default(),
        req.huawei_token.as_deref().unwrap_or_default(),
    )
    .map_err(|_| StatusCode::BAD_REQUEST)?;
    let id = req.device_id.as_deref().unwrap_or_default().trim();
    let platform = req.platform.as_deref().unwrap_or_default().trim();
    let user = p
        .user
        .as_ref()
        .and_then(|u| u.get_str("userId").ok())
        .unwrap_or_default();
    if user.is_empty() || id.is_empty() && dest.token.is_empty() {
        return Ok(());
    }
    if remove {
        devices.remove(user, id, &dest.address()).await
    } else {
        if (platform == HUAWEI_PLATFORM) != dest.huawei
            || platform == IOS_PLATFORM
                && dest.delivery_address(platform).encode_utf16().count() > 8192
        {
            return Err(StatusCode::BAD_REQUEST);
        }
        devices
            .register(user, id, dest.token, platform, req.notifications_enabled)
            .await
    }
    .map_err(|_| StatusCode::SERVICE_UNAVAILABLE)
}
pub fn routes(login: Arc<AccountLogin>) -> Router {
    Router::new()
        .route("/activities/chats/devices", post(change).delete(change))
        .with_state(login)
}

#[cfg(feature = "transport")]
pub fn remote_routes(login: Arc<AccountLogin>) -> Result<Router, Error> {
    Ok(Router::new()
        .route("/activities/chats/devices", post(remote).delete(remote))
        .layer(axum::Extension(ACCOUNT_DEVICES.client()?))
        .with_state(login))
}

#[cfg(test)]
mod tests {
    use super::*;
    use super::super::test_support::actor;
    use crate::mongo_test::{Mongo, cursor};
    use mongodb::bson::{Document, doc};
    use serde_json::json;

    #[cfg(feature = "transport")]
    #[tokio::test]
    async fn remote_devices_reject_missing_delegation_before_processing_the_body() {
        let mongo = Mongo::new(vec![]).await;
        let timeout = std::time::Duration::from_secs(1);
        let client = Arc::new(Client::new("http://127.0.0.1:0", "x".repeat(43), true, timeout, timeout).unwrap());
        let result = remote(
            actor(&mongo, "me"), Uri::from_static("/activities/chats/devices"), Method::POST,
            axum::Extension(client), None, Bytes::from_static(b"{"),
        ).await;
        assert_eq!(result, Err(StatusCode::FORBIDDEN));
        assert!(mongo.commands().is_empty());
    }

    #[cfg(feature = "transport")]
    #[tokio::test]
    async fn remote_devices_send_only_the_selected_user_and_require_confirmation() {
        use crate::domain::{
            accounts::transport::{DELEGATION, Device, REGISTER, REMOVE},
            chat::transport::tests::serve,
        };
        use axum::{Extension, Json, http::HeaderMap};
        let app = Router::new()
            .route(DELEGATION, post(|| async { Json(json!({"token":"mock-grant"})) }))
            .route(REGISTER, post(|headers: HeaderMap, Json(device): Json<Device>| async move {
                assert_eq!(headers["x-myscoutee-actor-delegation"], "mock-grant");
                assert_eq!(device.user_id, "me");
                assert_eq!(device.device_id.as_deref(), Some("phone"));
                assert_eq!(device.enabled, Some(true));
                Json(json!({"completed":true}))
            }))
            .route(REMOVE, post(|Json(device): Json<Device>| async move {
                assert_eq!(device.user_id, "me");
                assert_eq!(device.device_id.as_deref(), Some("phone"));
                Json(json!({"completed":false}))
            }));
        let (owner, listener) = serve(app).await;
        let client = Arc::new(owner);
        let proof = ParentProof::for_test(client.clone());
        let mongo = Mongo::new(vec![]).await;
        let body = Bytes::from_static(br#"{"userId":"foreign","deviceId":" phone ","notificationsEnabled":true}"#);
        for (method, expected) in [(Method::POST, Ok(())), (Method::DELETE, Err(StatusCode::SERVICE_UNAVAILABLE))] {
            let result = remote(
                actor(&mongo, "me"), Uri::from_static("/activities/chats/devices"), method,
                Extension(client.clone()), Some(Extension(proof.clone())), body.clone(),
            ).await;
            assert_eq!(result, expected);
        }
        assert!(mongo.commands().is_empty());
        listener.abort();
    }

    fn users(rows: Vec<Document>) -> Document {
        cursor("users", vec![doc! {"_id":"owner","devices":rows}])
    }

    fn written(n: i32) -> Document {
        doc! {"ok":1,"n":n,"nModified":n}
    }

    fn update_command(command: &Document) -> &Document {
        command.get_array("updates").unwrap()[0].as_document().unwrap()
    }

    fn devices(command: &Document) -> Vec<&Document> {
        update_command(command).get_document("u").unwrap().get_document("$set").unwrap()
            .get_array("devices").unwrap().iter().map(|d| d.as_document().unwrap()).collect()
    }

    #[tokio::test]
    async fn malformed_requests_and_empty_owners_never_access_accounts() {
        let mongo = Mongo::new(vec![]).await;
        let long = "😀".repeat(4094) + "x";
        for body in [
            String::new(), "{} {}".into(), " []".into(), r#"["phone"]"#.into(), r#"{"notificationsEnabled":"false"}"#.into(),
            r#"{"deviceId":1}"#.into(), r#"{"firebaseToken":"one","huaweiToken":"two"}"#.into(),
            r#"{"firebaseToken":"hms:x"}"#.into(), r#"{"firebaseToken":"ios:x"}"#.into(),
            r#"{"platform":"huawei-native","firebaseToken":"one"}"#.into(),
            r#"{"huaweiToken":"two"}"#.into(),
            json!({"platform":"ios-native","firebaseToken":long}).to_string(),
            json!({"platform":"huawei-native","huaweiToken":long}).to_string(),
        ] {
            assert_eq!(change(actor(&mongo, "me"), Uri::default(), Method::POST, body.into()).await,
                Err(StatusCode::BAD_REQUEST));
        }
        let mut missing = actor(&mongo, "me");
        missing.principal.user = None;
        change(missing, Uri::default(), Method::POST, r#"{"deviceId":"phone"}"#.into()).await.unwrap();
        for body in ["{}", "null", r#"{"deviceId":" "}"#] {
            change(actor(&mongo, "me"), Uri::default(), Method::POST, body.into()).await.unwrap();
        }
        change(actor(&mongo, "me"), "/?huaweiToken=two".parse().unwrap(),
            Method::DELETE, Bytes::new()).await.unwrap();
        assert!(mongo.commands().is_empty());
    }

    #[tokio::test]
    async fn registration_retries_against_the_current_devices_and_only_changes_the_owner() {
        let phone = doc! {"deviceId":"phone","firebaseToken":"old"};
        let other = doc! {"deviceId":"other","huaweiToken":"fresh"};
        let mongo = Mongo::new(vec![
            users(vec![phone.clone()]), written(0), users(vec![other.clone(), phone.clone()]), written(1),
            users(vec![other.clone()]), written(1), users(vec![]), written(1),
        ]).await;
        let limit = "😀".repeat(4094);
        for body in [
            json!({"userId":"forged","deviceId":" phone ","firebaseToken":" fresh ",
                   "platform":" ios-native ","notificationsEnabled":false}),
            json!({"platform":"huawei-native","huaweiToken":" fresh "}),
            json!({"platform":"ios-native","firebaseToken":limit}),
        ] {
            change(actor(&mongo, "me"), Uri::default(), Method::POST, body.to_string().into()).await.unwrap();
        }
        let commands = mongo.commands();
        for pair in commands.chunks_exact(2) {
            assert_eq!(pair[0].get_document("filter").unwrap(), &doc! {"userId":"me"});
        }
        assert_eq!(update_command(&commands[3]).get_document("q").unwrap(),
            &doc! {"_id":"owner","devices":[&other, phone]});
        let rows = devices(&commands[3]);
        assert_eq!(rows[0], &other);
        assert_eq!(rows[1].get_str("deviceId").unwrap(), "phone");
        assert_eq!(rows[1].get_str("firebaseToken").unwrap(), "fresh");
        assert_eq!(rows[1].get_str("platform").unwrap(), "ios-native");
        assert!(!rows[1].get_bool("notificationsEnabled").unwrap());
        assert_eq!(rows[1]["lastRegisteredAtIso"], rows[1]["lastSeenAtIso"]);
        let rows = devices(&commands[5]);
        assert_eq!(rows.len(), 1);
        assert_eq!(rows[0].get_str("deviceId").unwrap(), crate::common::name_uuid("hms:fresh"));
        assert!(rows[0].get_bool("notificationsEnabled").unwrap());
        assert_eq!(rows[0].get_str("huaweiToken").unwrap(), "fresh");
        assert_eq!(devices(&commands[7])[0].get_str("firebaseToken").unwrap(), limit);
    }

    #[tokio::test]
    async fn removal_checks_both_keys_again_after_rotation_and_prefers_the_body() {
        let phone = doc! {"deviceId":"phone","firebaseToken":"one"};
        let other = doc! {"deviceId":"second","huaweiToken":"two"};
        let before = || users(vec![phone.clone(), other.clone()]);
        let mongo = Mongo::new(vec![
            before(), written(0), users(vec![doc! {"deviceId":"phone","firebaseToken":"fresh"}]),
            before(), written(1), before(), written(1),
            cursor("users", vec![]), doc! {"ok":0,"code":9,"errmsg":"read"},
        ]).await;
        let uri: Uri = "/?deviceId=phone&firebaseToken=one".parse().unwrap();
        for body in ["", "", r#"{"huaweiToken":"two"}"#, r#"{"deviceId":"phone"}"#] {
            change(actor(&mongo, "me"), uri.clone(), Method::DELETE, body.into()).await.unwrap();
        }
        assert_eq!(change(actor(&mongo, "me"), uri, Method::DELETE, Bytes::new()).await,
            Err(StatusCode::SERVICE_UNAVAILABLE));
        let commands = mongo.commands();
        assert_eq!(devices(&commands[4]), [&other]);
        assert_eq!(devices(&commands[6]), [&phone]);
    }
}
