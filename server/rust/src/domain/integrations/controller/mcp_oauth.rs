use crate::domain::{
    accounts::AccountLogin,
    integrations::service::{
        integration_public_endpoint::resolve_endpoint,
        mcp_authorization::{OAuthError, Registration, bad},
    },
};
use axum::{
    Json, Router,
    extract::{OriginalUri, State, rejection::JsonRejection},
    http::{StatusCode, header},
    response::{IntoResponse, Response},
    routing::{get, post},
};
use mongodb::Database;
use serde_json::{Value, json};
use std::sync::Arc;

pub(super) fn routes() -> Router<Arc<AccountLogin>> {
    Router::new()
        .route("/mcp/oauth/metadata", get(discovery))
        .route("/mcp/oauth/resource", get(discovery))
        .route("/mcp/oauth/register", post(register))
        .route("/mcp/oauth/token", post(exchange))
}

fn realm(login: &AccountLogin) -> &Database {
    if login.config.mcp_demo_enabled() {
        &login.databases.demo
    } else {
        &login.databases.real
    }
}

fn fail((status, error): OAuthError) -> Response {
    let mut response = (
        status,
        [(header::CACHE_CONTROL, "no-store")],
        Json(json!({"error":error})),
    )
        .into_response();
    if status == StatusCode::UNAUTHORIZED {
        response.headers_mut().insert(
            header::WWW_AUTHENTICATE,
            r#"Basic realm="MyScoutee MCP""#.parse().unwrap(),
        );
    }
    response
}

async fn register(
    State(login): State<Arc<AccountLogin>>,
    OriginalUri(uri): OriginalUri,
    body: Result<Json<Registration>, JsonRejection>,
) -> Response {
    if uri.query().is_some() {
        return fail(bad("invalid_request"));
    }
    let Ok(Json(registration)) = body else {
        return fail(bad("invalid_client_metadata"));
    };
    match registration.register(realm(&login)).await {
        Ok(result) => (
            StatusCode::CREATED,
            [(header::CACHE_CONTROL, "no-store")],
            Json(result),
        )
            .into_response(),
        Err(e) => fail(e),
    }
}
async fn discovery(
    State(login): State<Arc<AccountLogin>>,
    OriginalUri(uri): OriginalUri,
) -> Result<Json<Value>, Response> {
    let origin = resolve_endpoint(realm(&login))
        .await
        .map_err(|_| fail((StatusCode::SERVICE_UNAVAILABLE, "server_error")))?
        .origin;
    if uri.path().ends_with("/resource") {
        return Ok(Json(
            json!({"resource":format!("{origin}/mcp/private"),"authorization_servers":[origin],"scopes_supported":["myscoutee:api"],"bearer_methods_supported":["header"]}),
        ));
    }
    Ok(Json(
        json!({"issuer":origin,"authorization_endpoint":format!("{origin}/mcp/authorize"),
        "token_endpoint":format!("{origin}/api/mcp/oauth/token"),"registration_endpoint":format!("{origin}/api/mcp/oauth/register"),
        "response_types_supported":["code"],"grant_types_supported":["authorization_code","refresh_token"],
        "token_endpoint_auth_methods_supported":["none","client_secret_basic","client_secret_post"],"code_challenge_methods_supported":["S256"],
        "scopes_supported":["myscoutee:api"],"authorization_response_iss_parameter_supported":true}),
    ))
}

use crate::domain::integrations::service::{integration_token::Tokens, mcp_authorization::OAuth};
use axum::{body::Bytes, extract::ConnectInfo, http::HeaderMap};
use base64::{
    Engine,
    engine::general_purpose::{STANDARD, STANDARD_NO_PAD},
};
use std::collections::HashMap;

fn client_credentials(
    form: &HashMap<String, String>,
    headers: &HeaderMap,
) -> Result<(String, Option<String>), OAuthError> {
    let unauthorized = (StatusCode::UNAUTHORIZED, "invalid_client");
    let id = form.get("client_id");
    let secret = form.get("client_secret");
    let (id, secret) = if let Some(h) = headers.get(header::AUTHORIZATION) {
        if secret.is_some() || h.len() > 4096 {
            return Err(unauthorized);
        }
        let raw = h
            .to_str()
            .ok()
            .and_then(|v| v.strip_prefix("Basic "))
            .ok_or(unauthorized)?;
        let raw = STANDARD
            .decode(raw)
            .or_else(|_| STANDARD_NO_PAD.decode(raw))
            .map_err(|_| unauthorized)?;
        let s = std::str::from_utf8(&raw).map_err(|_| unauthorized)?;
        let (left, right) = s.split_once(':').ok_or(unauthorized)?;
        let decode = |s: &str| {
            percent_encoding::percent_decode_str(&s.replace('+', " "))
                .decode_utf8()
                .map(|s| s.into_owned())
                .map_err(|_| unauthorized)
        };
        let name = decode(left)?;
        if id.is_some_and(|id| id != &name) {
            return Err(unauthorized);
        }
        (name, Some(decode(right)?))
    } else {
        (id.ok_or(unauthorized)?.clone(), secret.cloned())
    };
    if id.encode_utf16().count() > 80
        || secret
            .as_ref()
            .is_some_and(|s| s.encode_utf16().count() > 256)
    {
        return Err(unauthorized);
    }
    Ok((id, secret))
}

async fn exchange(
    State(login): State<Arc<AccountLogin>>,
    OriginalUri(uri): OriginalUri,
    ConnectInfo(peer): ConnectInfo<std::net::SocketAddr>,
    headers: HeaderMap,
    body: Bytes,
) -> Response {
    let result = async {
        if !headers
            .get(header::CONTENT_TYPE)
            .and_then(|v| v.to_str().ok())
            .and_then(|s| s.split(';').next())
            .is_some_and(|s| {
                s.trim()
                    .eq_ignore_ascii_case("application/x-www-form-urlencoded")
            })
        {
            return Err((StatusCode::UNSUPPORTED_MEDIA_TYPE, "invalid_request"));
        }
        if uri.query().is_some()
            || headers.get_all(header::AUTHORIZATION).iter().count() > 1
            || body.len() > 128 << 10
        {
            return Err(bad("invalid_request"));
        }
        let mut form = HashMap::new();
        for (k, v) in url::form_urlencoded::parse(&body) {
            if v.encode_utf16().count() > 2048
                || form.insert(k.into_owned(), v.into_owned()).is_some()
                || form.len() > 12
            {
                return Err(bad("invalid_request"));
            }
        }
        let (id, secret) = client_credentials(&form, &headers)?;
        let db = realm(&login);
        let oauth = OAuth {
            tokens: Tokens {
                db,
                disable_webhooks: None,
            },
            endpoint: resolve_endpoint(db)
                .await
                .map_err(|_| (StatusCode::SERVICE_UNAVAILABLE, "server_error"))?,
            manual_redirects: &login.config.manual_redirect_uris,
        };
        oauth
            .exchange(&form, &id, secret.as_deref(), &peer.ip().to_string())
            .await
    }
    .await;
    let mut response = match result {
        Ok(out) => ([(header::CACHE_CONTROL, "no-store")], Json(out)).into_response(),
        Err(e) => fail(e),
    };
    response
        .headers_mut()
        .insert(header::PRAGMA, "no-cache".parse().unwrap());
    response
}
