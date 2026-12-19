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
