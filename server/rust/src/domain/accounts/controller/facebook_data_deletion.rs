use crate::domain::accounts::{
    AccountLogin, FacebookDataDeletionResponse, query,
    service::{
        account_lifecycle::schedule_deletion,
        facebook_data_deletion::{confirmation, deletion_id, status_page},
        profile_status_work::StatusObserver,
    },
};
use axum::{
    Extension, Json,
    body::Bytes,
    extract::State,
    http::{HeaderMap, StatusCode, Uri},
    response::Html,
};
use mongodb::bson::{Document, doc};
use std::sync::Arc;
pub(super) async fn status(uri: Uri) -> Html<String> {
    Html(status_page(&query(&uri, "code").unwrap_or_default()))
}
pub(super) async fn callback(
    State(login): State<Arc<AccountLogin>>,
    Extension(observer): Extension<Option<StatusObserver>>,
    uri: Uri,
    headers: HeaderMap,
    body: Bytes,
) -> Result<Json<FacebookDataDeletionResponse>, StatusCode> {
    let signed = url::form_urlencoded::parse(&body)
        .find(|(k, _)| k == "signed_request")
        .map(|(_, v)| v.into_owned())
        .or_else(|| query(&uri, "signed_request"))
        .ok_or(StatusCode::BAD_REQUEST)?;
    let secret = &login.config.facebook_app_secret;
    if secret.trim().is_empty() {
        return Err(StatusCode::SERVICE_UNAVAILABLE);
    }
    let id = deletion_id(&signed, secret).ok_or(StatusCode::BAD_REQUEST)?;
    let accounts = login.select(&uri, &headers);
    let row = accounts
        .db()
        .collection::<Document>("users")
        .find_one(doc! {"facebookId":&id})
        .projection(doc! {"userId":1})
        .await
        .map_err(|_| StatusCode::SERVICE_UNAVAILABLE)?;
    if let Some(user) = row.as_ref().and_then(|r| r.get_str("userId").ok()) {
        schedule_deletion(
            accounts.db(),
            &login.databases.redis,
            accounts.sessions.demo,
            user,
            "facebook-data-deletion",
            observer,
        )
        .await
        .map_err(|_| StatusCode::SERVICE_UNAVAILABLE)?;
    }
    Ok(Json(confirmation(&id)))
}
