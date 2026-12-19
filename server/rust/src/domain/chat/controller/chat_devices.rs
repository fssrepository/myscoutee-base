use crate::domain::accounts::{
    AccountDevices, AccountLogin, Devices, HUAWEI_PLATFORM, IOS_PLATFORM, PushDestination,
    auth::Authenticated, query,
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
    let p = a.principal;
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
    let devices = Devices(&a.db);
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
