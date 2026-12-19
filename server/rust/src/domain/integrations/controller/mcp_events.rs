use super::integration_communication_read::Api;
use crate::domain::integrations::{
    Request,
    config::integration_token_authentication_filter::Client,
    service::{
        integration_token::MCP,
        mcp_event_callback::Callbacks,
        mcp_events::{EventError, Events},
    },
};
use axum::{Json, extract::State, http::StatusCode};
use serde_json::{Value, json};
use std::sync::LazyLock;

pub(crate) static CALLBACKS: LazyLock<Callbacks> = LazyLock::new(|| {
    let setting = |key: &str, default: u32| {
        std::env::var(format!("INTEGRATION_EVENTS_{key}"))
            .ok()
            .and_then(|v| v.parse().ok())
            .unwrap_or(default)
    };
    Callbacks::new(
        setting("REQUESTS_PER_SECOND", 4),
        setting("BURST", 4),
        setting("MAX_CONCURRENT", 8) as usize,
    )
});

fn events<'a>(api: &'a Api, client: &'a Client) -> Result<Events<'a>, StatusCode> {
    if client.identity.scope != MCP || client.identity.grant_id.is_empty() {
        return Err(StatusCode::FORBIDDEN);
    }
    Ok(Events {
        login: &api.login,
        client,
        workspace: api.config.workspace,
        ownership: api.config.event_ownership,
        callbacks: &CALLBACKS,
    })
}
type Output = Result<Json<Value>, StatusCode>;
fn protocol(result: Result<Value, EventError>) -> Output {
    match result {
        Ok(value) => Ok(Json(json!({"result":value}))),
        Err(EventError::Protocol(failure)) => Ok(Json(json!({"error":failure}))),
        Err(EventError::Storage) => Err(StatusCode::SERVICE_UNAVAILABLE),
    }
}
pub(super) async fn catalog(State(api): State<Api>, client: Client) -> Output {
    protocol(Ok(events(&api, &client)?.catalog()))
}
pub(super) async fn subscribe(
    State(api): State<Api>,
    client: Client,
    Json(r): Json<Request>,
) -> Output {
    protocol(events(&api, &client)?.subscribe(r).await)
}
pub(super) async fn unsubscribe(
    State(api): State<Api>,
    client: Client,
    Json(r): Json<Request>,
) -> Output {
    protocol(events(&api, &client)?.unsubscribe(r).await)
}
