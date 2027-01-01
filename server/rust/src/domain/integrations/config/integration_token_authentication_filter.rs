use crate::domain::{
    accounts::AccountLogin,
    chat::{mapper::chat::text, service::chat::admin},
    integrations::{
        IntegrationClientIdentity, Mode,
        service::{
            integration_public_endpoint::resolve_endpoint,
            integration_settings::profile_access,
            integration_token::{ADMIN, API, MCP, Tokens},
            mcp_authorization::{OAuth, Workspace},
        },
    },
};
use axum::{
    extract::ConnectInfo,
    http::{HeaderMap, StatusCode, request::Parts},
};
use mongodb::{
    Database,
    bson::{Document, doc},
};
use std::net::{IpAddr, SocketAddr};

pub struct Client {
    pub identity: IntegrationClientIdentity,
    pub db: Database,
    pub profile: Document,
    pub demo: bool,
    pub admin: bool,
    pub operator: bool,
    pub group_name: Option<String>,
}
pub fn active(row: &Document) -> bool {
    text(row, "deletedAtIso").is_empty()
        && !matches!(
            row.get_str("profileStatus")
                .unwrap_or_default()
                .to_lowercase()
                .as_str(),
            "blocked" | "deleted" | "inactive"
        )
        && !matches!(row.get_str("status").unwrap_or_default(), "B" | "D" | "I")
}

pub fn active_admin(row: &Document) -> bool {
    active(row) && admin(row)
}

fn address(headers: &HeaderMap, ip: IpAddr) -> String {
    if ip.is_loopback() || ip.is_unspecified() || matches!(ip,IpAddr::V4(v) if v.is_private()) {
        for key in ["x-forwarded-for", "x-real-ip"] {
            let raw = headers
                .get(key)
                .and_then(|v| v.to_str().ok())
                .unwrap_or_default();
            let addr = if key == "x-real-ip" {
                raw
            } else {
                raw.split(',').next().unwrap_or_default()
            }
            .trim();
            if addr.parse::<IpAddr>().is_ok() {
                return addr.into();
            }
        }
    }
    ip.to_string()
}

// Use the profile that owns the credential, regardless of the interactive session.
pub async fn authenticate(
    login: &AccountLogin,
    parts: &Parts,
    workspace: Option<Workspace>,
    admin_client: bool,
) -> Result<Client, StatusCode> {
    let denied = StatusCode::UNAUTHORIZED;
    let failed = StatusCode::INTERNAL_SERVER_ERROR;
    let header = |key: &str| {
        parts
            .headers
            .get(key)
            .and_then(|v| v.to_str().ok())
            .unwrap_or_default()
    };
    let raw = header("authorization")
        .strip_prefix("Bearer ")
        .ok_or(denied)?
        .trim();
    let mcp = !admin_client && raw.starts_with("mca_");
    let demo = if mcp {
        login.config.mcp_demo_enabled()
    } else {
        login.select(&parts.uri, &parts.headers).sessions.demo
    };
    let db = if demo {
        &login.databases.demo
    } else {
        &login.databases.real
    };
    let tokens = Tokens {
        db,
        disable_webhooks: None,
    };
    let identity = if mcp {
        let endpoint = resolve_endpoint(db)
            .await
            .map_err(|_| StatusCode::SERVICE_UNAVAILABLE)?;
        OAuth {
            tokens,
            endpoint,
            manual_redirects: &login.config.manual_redirect_uris,
        }
        .bearer(raw)
        .await
        .map_err(|e| e.0)?
    } else {
        let peer = parts
            .extensions
            .get::<ConnectInfo<SocketAddr>>()
            .map(|p| {
                if admin_client {
                    p.0.ip().to_string()
                } else {
                    address(&parts.headers, p.0.ip())
                }
            })
            .unwrap_or_default();
        tokens
            .authenticate(
                raw,
                header("x-myscoutee-client-id"),
                &peer,
                if admin_client { ADMIN } else { API },
            )
            .await
            .map_err(|_| failed)?
    }
    .filter(|id| !id.owner_user_id.is_empty())
    .ok_or(denied)?;
    load_client(login, db, demo, identity, workspace, admin_client).await
}

pub async fn load_client(
    login: &AccountLogin,
    db: &Database,
    demo: bool,
    mut identity: IntegrationClientIdentity,
    workspace: Option<Workspace>,
    admin_client: bool,
) -> Result<Client, StatusCode> {
    let failed = StatusCode::INTERNAL_SERVER_ERROR;
    let denied = StatusCode::UNAUTHORIZED;
    let profile = db
        .collection::<Document>("users")
        .find_one(doc! {"userId":&identity.owner_user_id})
        .await
        .map_err(|_| failed)?
        .filter(|row| {
            if admin_client {
                active_admin(row)
            } else {
                active(row)
            }
        })
        .ok_or(if admin_client {
            StatusCode::FORBIDDEN
        } else {
            denied
        })?;
    identity.access_mode =
        profile_access(&profile).ok_or(StatusCode::FORBIDDEN)?.effective(&identity.token_id, identity.scope == MCP);
    if identity.access_mode == Mode::Blocked {
        return Err(StatusCode::FORBIDDEN);
    }
    let group = text(&profile, "workspaceGroupId");
    let owner = text(&profile, "accountUserId");
    let group_name = if !admin_client && !group.is_empty() {
        Some(
            workspace.ok_or(StatusCode::FORBIDDEN)?(
                db.clone(),
                identity.owner_user_id.clone(),
                owner.into(),
                group.into(),
            )
            .await?,
        )
    } else {
        None
    };
    let base = !admin_client && group.is_empty() && owner.is_empty();
    let email = text(&profile, "email");
    let is_admin = base && login.roles(demo).settings.is_admin_email(email);
    let operator =
        base && (profile.get_bool("operator").unwrap_or(false) || login.config.is_operator(email));
    Ok(Client {
        identity,
        db: db.clone(),
        demo,
        profile,
        admin: is_admin,
        operator,
        group_name,
    })
}

impl Client {
    pub fn personal_read(&self) -> bool {
        !self.admin && !self.operator && self.identity.access_mode.allows_read()
    }
}
#[test]
fn integration_admin() {
    assert!(!active_admin(&doc! {"userId":"regular","admin":true}));
    assert!(active_admin(&doc! {"hostTier":"admin"}));
    assert!(!active_admin(&doc! {"hostTier":"admin","status":"B"}));
}
