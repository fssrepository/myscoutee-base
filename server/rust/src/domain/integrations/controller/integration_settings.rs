use crate::domain::{
    accounts::{AccountLogin, auth::Authenticated},
    integrations::{
        Mode,
        service::{
            integration_public_endpoint::resolve_endpoint,
            integration_settings::AccessUpdate,
            integration_token::*,
            mcp_authorization::{Authorization, Consent, OAuth, Workspace, redirect_uri},
        },
    },
};
use axum::{
    Extension, Json, Router,
    body::Bytes,
    extract::{Path, State, rejection::JsonRejection},
    http::{StatusCode, header},
    routing::post,
};
use serde::Deserialize;
use serde_json::{Value, json};
use std::sync::Arc;

#[derive(Clone, Copy, Default)]
pub struct Config {
    pub product: Option<fn() -> Router<super::Api>>,
    pub webhook: Option<super::integration_webhook::Watch>,
    pub event_ownership: Option<crate::domain::integrations::service::mcp_events::EventOwnership>,
    pub capabilities:
        Option<crate::domain::integrations::service::integration_capabilities::ProductCapabilities>,
    pub admin_statistics:
        Option<crate::domain::integrations::service::admin_client::AdminStatistics>,
    pub summaries: Option<
        fn(
            mongodb::Database,
            String,
        )
            -> futures_util::future::BoxFuture<'static, mongodb::error::Result<(Value, Value)>>,
    >,
    pub workspace: Option<Workspace>,
    pub disable_webhooks: Option<DisableWebhooks>,
}
#[derive(Clone, Copy)]
struct Settings {
    config: Config,
    scope: &'static str,
}

pub fn routes(
    login: Arc<AccountLogin>,
    config: Config,
    chats: crate::domain::chat::controller::chats::ChatState,
) -> Router {
    let mut router = Router::new();
    for (prefix, scope) in [
        ("/integrations", API),
        ("/admin/client-api", ADMIN),
        ("/integrations/mcp", MCP),
    ] {
        let endpoint = format!(
            "{prefix}/{}",
            if scope == MCP { "clients" } else { "tokens" }
        );
        let group = Router::new()
            .route(&endpoint, post(create))
            .route(&format!("{endpoint}/{{id}}"), axum::routing::delete(revoke))
            .route(&format!("{prefix}/settings"), axum::routing::get(read));
        let group = if scope == MCP {
            group
                .route("/integrations/mcp/authorization", post(authorization))
                .route("/integrations/mcp/consent", post(consent))
        } else {
            group.route(&format!("{prefix}/settings"), axum::routing::put(save))
        };
        let group = group.layer(Extension(Settings { config, scope }));
        router = router.merge(group);
    }
    router
        .merge(super::mcp_oauth::routes())
        .with_state(login.clone())
        .merge(super::integration_communication_read::routes(
            login, config, chats,
        ))
}

impl Settings {
    fn tokens<'a>(&self, a: &'a Authenticated) -> Result<Tokens<'a>, StatusCode> {
        if self.scope == ADMIN {
            let row = a.principal.user.as_ref().ok_or(StatusCode::FORBIDDEN)?;
            if !crate::domain::integrations::config::integration_token_authentication_filter::active_admin(row) {
                return Err(StatusCode::FORBIDDEN);
            }
        }
        Ok(Tokens {
            db: &a.db,
            disable_webhooks: self.config.disable_webhooks,
        })
    }
}
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct ClientRequest {
    name: String,
    redirect_uri: Option<String>,
}

async fn create(
    a: Authenticated,
    Extension(s): Extension<Settings>,
    body: Bytes,
) -> Result<([(header::HeaderName, &'static str); 1], Json<Value>), StatusCode> {
    let tokens = s.tokens(&a)?;
    let (request, redirect) = if s.scope == MCP {
        let client: ClientRequest =
            serde_json::from_slice(&body).map_err(|_| StatusCode::BAD_REQUEST)?;
        let redirect = client.redirect_uri.unwrap_or_default();
        if client.name.trim().is_empty()
            || client.name.encode_utf16().count() > 80
            || !redirect.is_empty() && !redirect_uri(&redirect)
        {
            return Err(StatusCode::BAD_REQUEST);
        }
        (
            TokenRequest {
                name: Some(client.name),
                expires_in_days: None,
            },
            redirect,
        )
    } else {
        let request = if body.is_empty() {
            None
        } else {
            serde_json::from_slice::<Option<TokenRequest>>(&body)
                .map_err(|_| StatusCode::BAD_REQUEST)?
        };
        if s.scope == ADMIN && request.is_none() {
            return Err(StatusCode::BAD_REQUEST);
        }
        (request.unwrap_or_default(), String::new())
    };
    let (token, secret) = tokens
        .create(&a.principal.actor.user_id, s.scope, request, &redirect, "")
        .await?;
    let view = token_view(&token, Mode::Write);
    let result = if s.scope == MCP {
        json!({"client":{"token":view,"redirectUri":redirect,"manual":true,"clientId":token.id},"secret":secret})
    } else {
        json!({"token":view,"value":secret})
    };
    Ok(([(header::CACHE_CONTROL, "no-store")], Json(result)))
}
async fn revoke(
    a: Authenticated,
    Extension(s): Extension<Settings>,
    Path(id): Path<String>,
) -> Result<(), StatusCode> {
    s.tokens(&a)?
        .revoke(&a.principal.actor.user_id, &id, s.scope)
        .await
}
impl Settings {
    async fn oauth<'a>(
        &self,
        a: &'a Authenticated,
        login: &'a AccountLogin,
    ) -> Result<OAuth<'a>, StatusCode> {
        let tokens = self.tokens(a)?;
        Ok(OAuth {
            tokens,
            endpoint: resolve_endpoint(&a.db)
                .await
                .map_err(|_| StatusCode::SERVICE_UNAVAILABLE)?,
            manual_redirects: &login.config.manual_redirect_uris,
        })
    }
    async fn load(
        &self,
        a: &Authenticated,
        login: &AccountLogin,
    ) -> Result<Json<Value>, StatusCode> {
        let oauth = self.oauth(a, login).await?;
        let mut view = oauth
            .settings(
                &a.principal.actor.user_id,
                self.scope,
                login.config.mcp_demo_enabled() == a.demo,
            )
            .await?;
        if let Some(summaries) = self.config.summaries
            && self.scope != MCP
        {
            let (affiliate, participants) = if self.scope == API {
                summaries(a.db.clone(), a.principal.actor.user_id.clone())
                    .await
                    .map_err(|_| StatusCode::INTERNAL_SERVER_ERROR)?
            } else {
                (Value::Null, Value::Null)
            };
            view["affiliate"] = affiliate;
            view["participants"] = participants;
        }
        Ok(Json(view))
    }
}

async fn read(
    a: Authenticated,
    Extension(s): Extension<Settings>,
    State(login): State<Arc<AccountLogin>>,
) -> Result<Json<Value>, StatusCode> {
    s.load(&a, &login).await
}
async fn save(
    a: Authenticated,
    Extension(s): Extension<Settings>,
    State(login): State<Arc<AccountLogin>>,
    body: Result<Json<AccessUpdate>, JsonRejection>,
) -> Result<Json<Value>, StatusCode> {
    let Json(request) = body.map_err(|_| StatusCode::BAD_REQUEST)?;
    s.tokens(&a)?
        .save_access(&a.principal.actor.user_id, s.scope, request)
        .await?;
    s.load(&a, &login).await
}
async fn authorization(
    a: Authenticated,
    Extension(s): Extension<Settings>,
    State(login): State<Arc<AccountLogin>>,
    body: Result<Json<Authorization>, JsonRejection>,
) -> Result<Json<Value>, StatusCode> {
    if a.demo != login.config.mcp_demo_enabled() {
        return Err(StatusCode::BAD_REQUEST);
    }
    let Json(authorization) = body.map_err(|_| StatusCode::BAD_REQUEST)?;
    let req = Consent {
        authorization,
        approve: false,
        profile_id: None,
    };
    s.oauth(&a, &login)
        .await?
        .authorize(&a.principal.actor.user_id, req, false, s.config.workspace)
        .await
        .map(Json)
}
async fn consent(
    a: Authenticated,
    Extension(s): Extension<Settings>,
    State(login): State<Arc<AccountLogin>>,
    body: Result<Json<Consent>, JsonRejection>,
) -> Result<([(header::HeaderName, &'static str); 1], Json<Value>), StatusCode> {
    if a.demo != login.config.mcp_demo_enabled() {
        return Err(StatusCode::BAD_REQUEST);
    }
    let Json(req) = body.map_err(|_| StatusCode::BAD_REQUEST)?;
    let result = s
        .oauth(&a, &login)
        .await?
        .authorize(&a.principal.actor.user_id, req, true, s.config.workspace)
        .await?;
    Ok(([(header::CACHE_CONTROL, "no-store")], Json(result)))
}
