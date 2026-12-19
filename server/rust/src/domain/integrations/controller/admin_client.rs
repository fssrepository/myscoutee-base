use super::integration_communication_read::Api;
use crate::domain::integrations::{
    config::integration_token_authentication_filter::{Client, active_admin, authenticate},
    service::admin_client::overview,
};
use axum::{
    Json,
    extract::{FromRequestParts, State},
    http::{StatusCode, request::Parts},
};
use serde_json::Value;

pub(super) struct AdminClient(Client);
impl FromRequestParts<Api> for AdminClient {
    type Rejection = StatusCode;
    async fn from_request_parts(parts: &mut Parts, api: &Api) -> Result<Self, StatusCode> {
        authenticate(&api.login, parts, api.config.workspace, true)
            .await
            .map(Self)
    }
}
type Output = Result<Json<Value>, StatusCode>;
pub(super) async fn admin_client(
    State(api): State<Api>,
    AdminClient(client): AdminClient,
) -> Output {
    overview(&client.db, &client.profile, api.config.admin_statistics)
        .await
        .map(Json)
        .map_err(|_| StatusCode::SERVICE_UNAVAILABLE)
}
pub(super) async fn role_read(api: State<Api>, client: Client) -> Output {
    if !client.admin || !client.identity.access_mode.allows_read() || !active_admin(&client.profile)
    {
        return Err(StatusCode::FORBIDDEN);
    }
    admin_client(api, AdminClient(client)).await
}
