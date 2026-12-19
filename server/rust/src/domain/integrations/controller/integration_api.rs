use super::integration_communication_read::Api;
use crate::domain::{
    chat::mapper::chat::{nullable, text},
    integrations::{
        config::integration_token_authentication_filter::Client,
        service::{
            integration_capabilities::PERSONAL_READ_OPERATIONS, integration_token::MAX_BATCH,
        },
    },
};
use axum::{Json, extract::State, http::StatusCode};
use serde_json::{Value, json};

pub(super) async fn connect(
    State(api): State<Api>,
    client: Client,
) -> Result<Json<Value>, StatusCode> {
    let read = client.identity.access_mode.allows_read();
    let (mut ops, mut invites) = (Vec::new(), Vec::new());
    if client.admin || client.operator {
        if read && client.admin {
            ops.push("adminOverview")
        }
        if read && client.operator && api.config.capabilities.is_some() {
            ops.extend(["operatorMeasurements", "operatorRevenueReports"])
        }
    } else if let Some(describe) = api.config.capabilities {
        (ops, invites) = describe(&client.db, &client.profile, read).await?;
    } else if read {
        ops.extend(PERSONAL_READ_OPERATIONS)
    }
    Ok(Json(
        json!({"connected":true,"maxBatchSize":MAX_BATCH,"profileId":client.identity.owner_user_id,
 "profileName":client.profile.get_str("name").ok(),"groupId":nullable(text(&client.profile,"workspaceGroupId")),
 "groupName":client.group_name.filter(|v|!v.is_empty()),"operations":ops,"inviteGroups":invites,"accessMode":client.identity.access_mode}),
    ))
}

pub(super) async fn watch(
    State(api): State<Api>,
    client: Client,
    Json(body): Json<Value>,
) -> Result<Json<Value>, StatusCode> {
    if client.admin || client.operator {
        return Err(StatusCode::FORBIDDEN);
    }
    let hooks = api.config.webhook.ok_or(StatusCode::NOT_FOUND)?;
    (hooks.configure)(client.db, client.identity, body)
        .await
        .map(Json)
}
