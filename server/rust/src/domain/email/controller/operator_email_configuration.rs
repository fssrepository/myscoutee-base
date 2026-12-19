use crate::domain::{
    accounts::{AccountLogin, auth::Operator},
    email::service::operator_email_configuration::{Save, save, snapshot},
    platform::service::DeploymentSecrets,
};
use axum::{Json, Router, extract::rejection::JsonRejection, http::StatusCode, routing::get};
use serde_json::Value;
use std::sync::Arc;
async fn read(Operator(a): Operator) -> Result<Json<Value>, StatusCode> {
    snapshot(&a.db).await.map(Json)
}
async fn update(
    Operator(a): Operator,
    body: Result<Json<Save>, JsonRejection>,
) -> Result<Json<Value>, StatusCode> {
    let Json(q) = body.map_err(|_| StatusCode::BAD_REQUEST)?;
    save(&a.db, &DeploymentSecrets, q).await.map(Json)
}
pub(super) fn routes(login: Arc<AccountLogin>) -> Router {
    Router::new()
        .route("/operator/email-configuration", get(read).put(update))
        .with_state(login)
}
