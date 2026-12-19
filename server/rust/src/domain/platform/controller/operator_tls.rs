use crate::{
    common::bootstrap::{Error, env_or},
    domain::{
        accounts::{
            AccountLogin,
            auth::{Authenticated, Operator},
        },
        platform::{
            Action, TlsConfigurationDto, TlsConfigurationUpdateDto, TlsJobDto, TlsService,
            TlsTestKind, TlsTestRequestDto, service::InvalidTlsRequest,
        },
    },
};
use axum::{
    Extension, Json, Router,
    extract::{Path, rejection::JsonRejection},
    http::StatusCode,
    routing::{get, post},
};
use std::sync::Arc;

pub fn routes(login: Arc<AccountLogin>, state_dir: &str) -> Router {
    Router::new()
        .route("/operator/configuration/tls", get(configuration).put(apply))
        .route("/operator/configuration/tls/tests", post(test))
        .route("/operator/configuration/tls/jobs/{jobId}", get(status))
        .layer(Extension(TlsService {
            enabled: env_or("OPERATOR_TLS_ENABLED", "false").eq_ignore_ascii_case("true"),
            state_dir: env_or("OPERATOR_TLS_STATE_DIR", state_dir).into(),
            demo: false,
        }))
        .with_state(login)
}

async fn execute<T: Send + 'static>(
    a: Authenticated,
    mut service: TlsService,
    op: impl FnOnce(TlsService, String) -> Result<T, Error> + Send + 'static,
) -> Result<T, StatusCode> {
    service.demo = a.demo;
    tokio::task::spawn_blocking(move || op(service, a.principal.actor.user_id))
        .await
        .map_err(|_| StatusCode::SERVICE_UNAVAILABLE)?
        .map_err(|e| {
            if e.is::<InvalidTlsRequest>() {
                StatusCode::BAD_REQUEST
            } else {
                StatusCode::SERVICE_UNAVAILABLE
            }
        })
}

async fn configuration(
    Operator(a): Operator,
    Extension(tls): Extension<TlsService>,
) -> Result<Json<TlsConfigurationDto>, StatusCode> {
    execute(a, tls, |s, _| s.configuration()).await.map(Json)
}

async fn status(
    Operator(a): Operator,
    Extension(tls): Extension<TlsService>,
    Path(id): Path<String>,
) -> Result<Json<TlsJobDto>, StatusCode> {
    execute(a, tls, move |s, _| s.status(&id))
        .await?
        .map(Json)
        .ok_or(StatusCode::NOT_FOUND)
}

async fn apply(
    Operator(a): Operator,
    Extension(tls): Extension<TlsService>,
    body: Result<Json<TlsConfigurationUpdateDto>, JsonRejection>,
) -> Result<(StatusCode, Json<TlsJobDto>), StatusCode> {
    let Json(update) = body.map_err(|_| StatusCode::BAD_REQUEST)?;
    let email = &update.contact_email;
    if !email.is_empty()
        && (!email.split_once('@').is_some_and(|(name, host)| {
            !name.is_empty() && !host.is_empty() && !host.contains('@') && !host.ends_with('.')
        }) || email.chars().any(char::is_whitespace))
    {
        return Err(StatusCode::BAD_REQUEST);
    }
    let job = execute(a, tls, move |s, actor| {
        s.enqueue(Action::Apply, &update, &actor)
    })
    .await?;
    Ok((StatusCode::ACCEPTED, Json(job)))
}

async fn test(
    Operator(a): Operator,
    Extension(tls): Extension<TlsService>,
    body: Result<Json<TlsTestRequestDto>, JsonRejection>,
) -> Result<(StatusCode, Json<TlsJobDto>), StatusCode> {
    let Json(request) = body.map_err(|_| StatusCode::BAD_REQUEST)?;
    let update = request.configuration.ok_or(StatusCode::BAD_REQUEST)?;
    let action = match request.kind {
        TlsTestKind::Domain => Action::TestDomain,
        TlsTestKind::Certificate => Action::TestCertificate,
    };
    let job = execute(a, tls, move |s, actor| s.enqueue(action, &update, &actor)).await?;
    Ok((StatusCode::ACCEPTED, Json(job)))
}
