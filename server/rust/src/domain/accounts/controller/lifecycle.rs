use super::auth::Authenticated;
use crate::domain::accounts::{
    AccountLogin,
    service::{
        account_lifecycle::schedule_deletion,
        profile_status_work::{StatusObserver, watch},
    },
};
use crate::{common::bootstrap::header, domain::localization::Cache};
use axum::{Extension, Json, Router, body::Bytes, http::StatusCode, routing::post};
use serde_json::{Value, json};
use std::sync::Arc;

pub fn routes(
    login: Arc<AccountLogin>,
    observer: Option<StatusObserver>,
    labels: [Cache; 2],
) -> Router {
    watch(&login.databases, observer.clone());
    Router::new()
        .route(
            "/auth/facebook/data-deletion",
            post(super::facebook_data_deletion::callback),
        )
        .route(
            "/auth/facebook/data-deletion/status",
            axum::routing::get(super::facebook_data_deletion::status),
        )
        .route("/auth/me/delete", post(delete).layer(Extension(labels)))
        .layer(Extension(observer))
        .with_state(login)
}
async fn delete(
    headers: axum::http::HeaderMap,
    Extension(labels): Extension<[Cache; 2]>,
    a: Authenticated,
    Extension(observer): Extension<Option<StatusObserver>>,
    body: Bytes,
) -> Result<Json<Value>, StatusCode> {
    let input: Value = if body.is_empty() {
        Value::Null
    } else {
        serde_json::from_slice(&body).map_err(|_| StatusCode::BAD_REQUEST)?
    };
    if !input.is_null() && !input.is_object() {
        return Err(StatusCode::BAD_REQUEST);
    }
    let failed = async || {
        Json(
            json!({"submitted":false,"message":labels[usize::from(a.demo)].messages(crate::common::bootstrap::header(&headers,"accept-language")).await.snapshot().request_message(header(&headers,"accept-language"),"account.delete.error")}),
        )
    };
    let Some(id) = a.selected_id() else {
        return Ok(failed().await);
    };
    if !a.optional
        && input["userId"]
            .as_str()
            .is_some_and(|s| !s.trim().is_empty() && s.trim() != id)
    {
        return Err(StatusCode::FORBIDDEN);
    }
    a.require_profile_policy(id, "user.profile.delete").await?;
    let ok = schedule_deletion(&a.db, &a.redis, a.demo, id, "status:D", observer)
        .await
        .map_err(|_| StatusCode::SERVICE_UNAVAILABLE)?;
    Ok(if ok {
        Json(json!({"submitted":true,"message":null}))
    } else {
        failed().await
    })
}
