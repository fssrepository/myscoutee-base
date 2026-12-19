use crate::domain::integrations::{McpOAuthClient, repository::queries};
use axum::http::StatusCode;
use mongodb::{
    Database,
    bson::{DateTime, doc},
};
use serde::Deserialize;
use serde_json::{Value, json};
use url::Url;
use uuid::Uuid;

pub const MCP_SCOPE: &str = "myscoutee:api";
static REGISTRATION: tokio::sync::Mutex<()> = tokio::sync::Mutex::const_new(());

pub fn redirect_uri(raw: &str) -> bool {
    if raw.encode_utf16().count() > 2048
        || raw.contains(['#', '*', ' ', '\\'])
        || raw.chars().any(char::is_control)
    {
        return false;
    }
    let Ok(uri) = Url::parse(raw) else {
        return false;
    };
    let Some((_, rest)) = raw.split_once("://") else {
        return false;
    };
    let authority = rest.split(['/', '?']).next().unwrap_or_default();
    if authority.is_empty() || authority.contains('@') || !uri.has_host() {
        return false;
    }
    let host = authority
        .rsplit_once(':')
        .filter(|(_, port)| port.bytes().all(|b| b.is_ascii_digit()))
        .map(|(h, _)| h)
        .unwrap_or(authority);
    raw.starts_with("https://")
        || raw.starts_with("http://") && matches!(host, "localhost" | "127.0.0.1" | "[::1]")
}
#[derive(Deserialize)]
pub struct Registration {
    client_name: String,
    redirect_uris: Vec<String>,
    token_endpoint_auth_method: Option<String>,
    grant_types: Option<Vec<String>>,
    response_types: Option<Vec<String>>,
    scope: Option<String>,
}
pub type OAuthError = (StatusCode, &'static str);
pub type OAuthResult<T> = Result<T, OAuthError>;
const FAILURE: OAuthError = (StatusCode::INTERNAL_SERVER_ERROR, "server_error");
pub const fn bad(reason: &'static str) -> OAuthError {
    (StatusCode::BAD_REQUEST, reason)
}

impl Registration {
    pub async fn register(self, db: &Database) -> OAuthResult<Value> {
        if self.client_name.trim().is_empty()
            || self.client_name.encode_utf16().count() > 80
            || !(1..=5).contains(&self.redirect_uris.len())
            || self
                .token_endpoint_auth_method
                .as_deref()
                .is_some_and(|s| s != "none")
            || self.scope.as_deref().is_some_and(|s| s != MCP_SCOPE)
            || self.response_types.is_some_and(|v| v != ["code"])
            || self.grant_types.is_some_and(|v| {
                !v.iter().any(|g| g == "authorization_code")
                    || v.iter()
                        .any(|g| !matches!(g.as_str(), "authorization_code" | "refresh_token"))
            })
        {
            return Err(bad("invalid_client_metadata"));
        }
        let mut redirects = Vec::new();
        for uri in self.redirect_uris {
            if !redirect_uri(&uri) {
                return Err(bad("invalid_request"));
            }
            if !redirects.contains(&uri) {
                redirects.push(uri)
            }
        }
        let _lock = REGISTRATION.lock().await;
        let c = db.collection::<McpOAuthClient>(McpOAuthClient::COLLECTION);
        let now = DateTime::now();
        if queries::clients_since(db, DateTime::from_millis(now.timestamp_millis() - 60000))
            .await
            .map_err(|_| FAILURE)?
            >= 60
            || c.count_documents(doc! {}).await.map_err(|_| FAILURE)? >= 10000
        {
            return Err((StatusCode::TOO_MANY_REQUESTS, "temporarily_unavailable"));
        }
        let row = McpOAuthClient {
            id: format!("mcp_{}", Uuid::new_v4()),
            name: self.client_name.trim().into(),
            redirect_uris: redirects,
            created_at: Some(now),
            expires_at: Some(DateTime::from_millis(
                now.timestamp_millis() + 90 * 86400000,
            )),
        };
        c.insert_one(&row).await.map_err(|_| FAILURE)?;
        Ok(
            json!({"client_id":row.id,"client_id_issued_at":now.timestamp_millis()/1000,"client_name":row.name,
  "redirect_uris":row.redirect_uris,"token_endpoint_auth_method":"none","grant_types":["authorization_code","refresh_token"],"response_types":["code"],"scope":MCP_SCOPE}),
        )
    }
}

use super::{
    integration_public_endpoint::Endpoint,
    integration_settings::load_profile,
    integration_token::{MCP, Tokens, active, hash, random_value},
};
use crate::{
    common::{mongo_id, parse_exact_instant},
    domain::integrations::{
        IntegrationClientIdentity, IntegrationToken as Token, McpAuthorization as Grant, Mode,
        repository::Authorizations,
    },
};
use std::collections::HashMap;
use time::OffsetDateTime;

pub struct OAuth<'a> {
    pub tokens: Tokens<'a>,
    pub endpoint: Endpoint,
    pub manual_redirects: &'a [String],
}
struct Identity {
    name: String,
    owner: Option<String>,
    redirects: Vec<String>,
}

const INVALID_CLIENT: OAuthError = bad("invalid_client");
const UNAUTHORIZED: OAuthError = (StatusCode::UNAUTHORIZED, "invalid_client");
const INVALID_GRANT: OAuthError = bad("invalid_grant");

impl OAuth<'_> {
    async fn registered(&self, id: &str) -> OAuthResult<Option<McpOAuthClient>> {
        self.tokens
            .db
            .collection::<McpOAuthClient>(McpOAuthClient::COLLECTION)
            .find_one(doc! {"_id":id,"expiresAt":{"$gt":DateTime::now()}})
            .await
            .map_err(|_| FAILURE)
    }
    async fn client(&self, id: &str) -> OAuthResult<Identity> {
        if id.is_empty() || id.encode_utf16().count() > 80 {
            return Err(INVALID_CLIENT);
        }
        if id.starts_with("mcp_") {
            let c = self.registered(id).await?.ok_or(INVALID_CLIENT)?;
            return Ok(Identity {
                name: c.name,
                owner: None,
                redirects: c.redirect_uris,
            });
        }
        let t = self
            .tokens
            .db
            .collection::<Token>(Token::COLLECTION)
            .find_one(doc! {"_id":mongo_id::value(id)})
            .await
            .map_err(|_| FAILURE)?
            .filter(|t| {
                active(t)
                    && t.scope == MCP
                    && t.oauth_client_id.is_empty()
                    && !t.owner_user_id.is_empty()
            })
            .ok_or(INVALID_CLIENT)?;
        let redirects = if t.redirect_uri.trim().is_empty() {
            self.manual_redirects.to_vec()
        } else {
            vec![t.redirect_uri]
        };
        if !redirects.iter().all(|uri| redirect_uri(uri)) {
            return Err(bad("invalid_request"));
        }
        Ok(Identity {
            name: t.name,
            owner: Some(t.owner_user_id),
            redirects,
        })
    }

    // A grant remains usable only while the profile still permits the linked client.
    async fn connection(&self, g: &Grant) -> OAuthResult<Option<Token>> {
        let id = if g.token_id.is_empty() {
            &g.client_id
        } else {
            &g.token_id
        };
        let Some(t) = queries::owner_token(self.tokens.db, id, &g.owner_user_id)
            .await
            .map_err(|_| FAILURE)?
            .filter(|t| active(t) && t.scope == MCP)
        else {
            return Ok(None);
        };
        if t.oauth_client_id.is_empty() {
            if t.id != g.client_id {
                return Ok(None);
            }
        } else if t.oauth_client_id != g.client_id || self.registered(&g.client_id).await?.is_none()
        {
            return Ok(None);
        }
        let profile = load_profile(self.tokens.db, &t.owner_user_id)
            .await
            .map_err(|_| FAILURE)?;
        if !profile.is_some_and(|p| p.access.effective(id, true) != Mode::Blocked) {
            return Ok(None);
        }
        Ok(Some(t))
    }

    pub async fn exchange(
        &self,
        form: &HashMap<String, String>,
        id: &str,
        secret: Option<&str>,
        address: &str,
    ) -> OAuthResult<Value> {
        let client = self.client(id).await?;
        if client.owner.is_none() {
            if secret.is_some() {
                return Err(UNAUTHORIZED);
            }
        } else {
            self.tokens
                .authenticate(secret.ok_or(UNAUTHORIZED)?, id, address, MCP)
                .await
                .map_err(|_| FAILURE)?
                .filter(|t| t.token_id == id)
                .ok_or(UNAUTHORIZED)?;
        }
        let resource = self.endpoint.resource();
        let get = |key: &str| form.get(key).map(String::as_str).unwrap_or_default();
        if get("resource") != resource {
            return Err(bad("invalid_target"));
        }
        if form.contains_key("scope") && get("scope") != MCP_SCOPE {
            return Err(bad("invalid_scope"));
        }
        let grants = Authorizations(self.tokens.db);
        let access = random_value("mca_").map_err(|_| FAILURE)?;
        let refresh = random_value("mcr_").map_err(|_| FAILURE)?;
        let bounded = |key: &str| {
            form.get(key)
                .filter(|s| s.encode_utf16().count() <= 256)
                .ok_or(INVALID_GRANT)
        };
        let expires = match get("grant_type") {
            "authorization_code" => {
                let verifier = get("code_verifier");
                if !(43..=128).contains(&verifier.len())
                    || !verifier
                        .bytes()
                        .all(|b| b.is_ascii_alphanumeric() || b"._~-".contains(&b))
                {
                    return Err(INVALID_GRANT);
                }
                let code = grants
                    .consume_code(
                        &hash(bounded("code")?),
                        id,
                        get("redirect_uri"),
                        &resource,
                        &hash(verifier),
                    )
                    .await
                    .map_err(|_| FAILURE)?
                    .ok_or(INVALID_GRANT)?;
                let token = self.connection(&code).await?.ok_or(INVALID_GRANT)?;
                if client
                    .owner
                    .as_ref()
                    .is_some_and(|owner| owner != &code.owner_user_id)
                {
                    return Err(INVALID_GRANT);
                }
                let expires = parse_exact_instant(&token.expires_at_iso)
                    .ok_or(INVALID_GRANT)?
                    .unix_timestamp();
                let grant = Grant {
                    id: Uuid::new_v4().to_string(),
                    kind: "grant".into(),
                    client_id: id.into(),
                    token_id: token.id,
                    owner_user_id: code.owner_user_id,
                    resource,
                    access_hash: hash(&access),
                    refresh_hash: hash(&refresh),
                    access_expires_at: Some(DateTime::from_millis(
                        DateTime::now().timestamp_millis() + 3600000,
                    )),
                    expires_at: Some(
                        DateTime::parse_rfc3339_str(&token.expires_at_iso)
                            .map_err(|_| INVALID_GRANT)?,
                    ),
                    ..Default::default()
                };
                grants.save(&grant).await.map_err(|_| FAILURE)?;
                expires
            }
            "refresh_token" => {
                let old = hash(bounded("refresh_token")?);
                let Some(grant) = grants
                    .rotate(&old, id, &resource, &hash(&access), &hash(&refresh))
                    .await
                    .map_err(|_| FAILURE)?
                else {
                    grants
                        .revoke_replayed_refresh(&old, id)
                        .await
                        .map_err(|_| FAILURE)?;
                    return Err(INVALID_GRANT);
                };
                self.connection(&grant).await?.ok_or(INVALID_GRANT)?;
                grant.expires_at.ok_or(INVALID_GRANT)?.timestamp_millis() / 1000
            }
            _ => return Err(bad("unsupported_grant_type")),
        };
        Ok(
            json!({"access_token":access,"refresh_token":refresh,"token_type":"Bearer","expires_in":(expires-OffsetDateTime::now_utc().unix_timestamp()).clamp(0,3600),"scope":MCP_SCOPE}),
        )
    }

    pub async fn bearer(&self, bearer: &str) -> OAuthResult<Option<IntegrationClientIdentity>> {
        if !bearer.strip_prefix("mca_").is_some_and(valid_challenge) {
            return Ok(None);
        }
        let Some(grant) = Authorizations(self.tokens.db)
            .access(&hash(bearer), &self.endpoint.resource())
            .await
            .map_err(|_| FAILURE)?
        else {
            return Ok(None);
        };
        Ok(self
            .connection(&grant)
            .await?
            .map(|t| IntegrationClientIdentity {
                owner_user_id: t.owner_user_id,
                token_id: t.id,
                client_id: grant.client_id,
                scope: MCP.into(),
                access_mode: Mode::Write,
                grant_id: grant.id,
            }))
    }
    pub async fn active_grant(
        &self,
        id: &str,
        owner: &str,
        token: &str,
        client: &str,
    ) -> OAuthResult<bool> {
        let Some(g) = Authorizations(self.tokens.db)
            .active_grant(id, owner, client, &self.endpoint.resource())
            .await
            .map_err(|_| FAILURE)?
        else {
            return Ok(false);
        };
        Ok(self.connection(&g).await?.is_some_and(|t| t.id == token))
    }
}
fn valid_challenge(s: &str) -> bool {
    s.len() == 43
        && s.bytes()
            .all(|b| b.is_ascii_alphanumeric() || b"-_".contains(&b))
}

use super::integration_token::TokenRequest;
use futures_util::future::BoxFuture;
pub type Workspace =
    fn(Database, String, String, String) -> BoxFuture<'static, Result<String, StatusCode>>;

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Authorization {
    client_id: String,
    redirect_uri: String,
    resource: String,
    scope: String,
    response_type: String,
    code_challenge: String,
    code_challenge_method: String,
    state: Option<String>,
}
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Consent {
    pub authorization: Authorization,
    #[serde(default)]
    pub approve: bool,
    pub profile_id: Option<String>,
}

impl OAuth<'_> {
    pub async fn authorize(
        &self,
        actor: &str,
        request: Consent,
        consent: bool,
        workspace: Option<Workspace>,
    ) -> Result<Value, StatusCode> {
        let bad = StatusCode::BAD_REQUEST;
        let failure = StatusCode::INTERNAL_SERVER_ERROR;
        let r = request.authorization;
        if r.response_type != "code"
            || r.code_challenge_method != "S256"
            || !valid_challenge(&r.code_challenge)
            || r.state
                .as_ref()
                .is_some_and(|s| s.encode_utf16().count() > 1024)
        {
            return Err(bad);
        }
        let client = self.client(&r.client_id).await.map_err(|e| e.0)?;
        if !client.redirects.contains(&r.redirect_uri)
            || r.resource != self.endpoint.resource()
            || r.scope != MCP_SCOPE
        {
            return Err(bad);
        }
        let owner = match client.owner.as_deref() {
            Some(id) => id,
            None if consent => request.profile_id.as_deref().ok_or(bad)?,
            None => actor,
        };
        if consent && request.profile_id.as_deref().is_some_and(|id| id != owner) {
            return Err(bad);
        }
        let db = self.tokens.db;
        let p = load_profile(db, owner)
            .await
            .map_err(|_| failure)?
            .ok_or(bad)?;
        if actor != owner {
            let current = load_profile(db, actor)
                .await
                .map_err(|_| failure)?
                .ok_or(bad)?;
            if current.account != p.account {
                return Err(StatusCode::FORBIDDEN);
            }
        }
        let group = if p.workspace.trim().is_empty() {
            None
        } else {
            Some(workspace.ok_or(bad)?(db.clone(), owner.into(), p.account, p.workspace).await?)
        };
        if !consent {
            let id = if client.owner.is_some() {
                r.client_id
            } else {
                self.tokens
                    .active(owner)
                    .await?
                    .into_iter()
                    .find(|t| t.scope == MCP && t.oauth_client_id == r.client_id)
                    .map(|t| t.id)
                    .unwrap_or_default()
            };
            return Ok(
                json!({"clientName":client.name,"profileName":p.name,"groupName":group,
    "redirectUri":r.redirect_uri,"profileId":owner,"accessMode":p.access.effective(&id,true)}),
            );
        }
        let response = if request.approve {
            if p.access.mcp == Mode::Blocked {
                return Err(bad);
            }
            let id = if client.owner.is_some() {
                r.client_id.clone()
            } else {
                self.tokens
                    .create(
                        owner,
                        MCP,
                        TokenRequest {
                            name: Some(client.name),
                            expires_in_days: None,
                        },
                        &r.redirect_uri,
                        &r.client_id,
                    )
                    .await?
                    .0
                    .id
            };
            if p.access.effective(&id, true) == Mode::Blocked {
                return Err(bad);
            }
            let code = random_value("mcc_")?;
            let value = Grant {
                id: hash(&code),
                kind: "code".into(),
                client_id: r.client_id,
                token_id: id,
                owner_user_id: owner.into(),
                redirect_uri: r.redirect_uri.clone(),
                resource: r.resource,
                challenge: r.code_challenge,
                expires_at: Some(DateTime::from_millis(
                    DateTime::now().timestamp_millis() + 300000,
                )),
                ..Default::default()
            };
            Authorizations(db).save(&value).await.map_err(|_| failure)?;
            format!("code={code}")
        } else {
            "error=access_denied".into()
        };
        let sep = if r.redirect_uri.contains('?') {
            '&'
        } else {
            '?'
        };
        let mut params = url::form_urlencoded::Serializer::new(String::new());
        params.append_pair("iss", &self.endpoint.origin);
        if let Some(state) = r.state {
            params.append_pair("state", &state);
        }
        Ok(json!({"url":format!("{}{sep}{response}&{}",r.redirect_uri,params.finish())}))
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn mcp_authorization() {
        // S256 verifier and challenge from RFC 7636, appendix B.
        assert_eq!(
            hash("dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk"),
            "E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM"
        );
        for uri in [
            "http://127.0.0.1:6274/oauth/callback",
            "https://example.org/cb?from=app",
        ] {
            assert!(redirect_uri(uri))
        }
        for uri in [
            "http://example.org/cb",
            "https://user@example.org/cb",
            "https://example.org/#token",
            "https://*.example.org/cb",
        ] {
            assert!(!redirect_uri(uri))
        }
        let mut access = crate::domain::integrations::IntegrationAccess {
            mcp: Mode::Read,
            clients: [("app".into(), Mode::Full)].into(),
            ..Default::default()
        };
        assert_eq!(access.effective("app", true), Mode::Read);
        assert_eq!(access.effective("app", false), Mode::Full);
        access.mcp = Mode::Blocked;
        assert_eq!(access.effective("app", true), Mode::Blocked);
    }
}
