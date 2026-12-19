use crate::{
    common::{bootstrap::Error, iso, mongo_id, parse_exact_instant},
    domain::integrations::{
        IntegrationClientIdentity, IntegrationToken as Token, Mode,
        repository::{Authorizations, queries},
    },
};
use axum::http::StatusCode;
use base64::{Engine, engine::general_purpose::URL_SAFE_NO_PAD};
use futures_util::future::BoxFuture;
use mongodb::{
    Database,
    bson::{Bson, doc},
    options::ReturnDocument,
};
use ring::{
    digest,
    rand::{SecureRandom, SystemRandom},
};
use serde_json::{Value, json};
use time::{Duration, OffsetDateTime};
use uuid::Uuid;

pub const API: &str = "integration";
pub const ADMIN: &str = "admin-client";
pub const MCP: &str = "mcp";
pub const MAX_TOKENS: usize = 3;
pub const MAX_BATCH: usize = 1000;
const FAILURE: StatusCode = StatusCode::INTERNAL_SERVER_ERROR;
static ISSUANCE: tokio::sync::Mutex<()> = tokio::sync::Mutex::const_new(());

#[derive(Default, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TokenRequest {
    pub name: Option<String>,
    pub expires_in_days: Option<i32>,
}

pub type DisableWebhooks = fn(Database, String) -> BoxFuture<'static, mongodb::error::Result<()>>;
pub struct Tokens<'a> {
    pub db: &'a Database,
    pub disable_webhooks: Option<DisableWebhooks>,
}

pub fn random_value(prefix: &str) -> Result<String, StatusCode> {
    let mut data = [0; 32];
    SystemRandom::new().fill(&mut data).map_err(|_| FAILURE)?;
    Ok(format!("{prefix}{}", URL_SAFE_NO_PAD.encode(data)))
}
pub(super) fn hash(value: &str) -> String {
    URL_SAFE_NO_PAD.encode(digest::digest(&digest::SHA256, value.as_bytes()))
}
fn shorten(s: &str, n: usize) -> String {
    String::from_utf16_lossy(&s.trim().encode_utf16().take(n).collect::<Vec<_>>())
}
pub(super) fn active(t: &Token) -> bool {
    t.revoked_at_iso.trim().is_empty()
        && parse_exact_instant(&t.expires_at_iso)
            .is_some_and(|date| date > OffsetDateTime::now_utc())
}
pub(super) fn scope_of(t: &Token) -> &str {
    if t.scope.trim().is_empty() {
        API
    } else {
        &t.scope
    }
}
fn nullable(s: &str) -> Option<&str> {
    (!s.is_empty()).then_some(s)
}
pub fn token_view(t: &Token, mode: Mode) -> Value {
    json!({"id":t.id,"name":t.name,"prefix":t.token_prefix,"createdAt":t.created_at_iso,"expiresAt":t.expires_at_iso,
 "claimedAt":nullable(&t.claimed_at_iso),"claimedAddress":nullable(&t.claimed_address),"lastUsedAt":nullable(&t.last_used_at_iso),"accessMode":mode})
}

impl Tokens<'_> {
    pub async fn active(&self, owner: &str) -> Result<Vec<Token>, StatusCode> {
        let owner = owner.trim();
        if owner.is_empty() {
            return Err(StatusCode::UNAUTHORIZED);
        }
        let mut tokens = queries::owner_tokens(self.db, owner)
            .await
            .map_err(|_| FAILURE)?;
        tokens.retain(active);
        Ok(tokens)
    }
    // A registered OAuth client has one connection per profile. Its secret is
    // discarded by the caller and can never be returned by a settings read.
    pub async fn create(
        &self,
        owner: &str,
        scope: &str,
        request: TokenRequest,
        redirect: &str,
        oauth_client: &str,
    ) -> Result<(Token, String), StatusCode> {
        let _lock = ISSUANCE.lock().await;
        let tokens = self.active(owner).await?;
        let mut count = 0;
        for t in tokens {
            if scope_of(&t) != scope {
                continue;
            }
            if scope == MCP && !oauth_client.is_empty() && t.oauth_client_id == oauth_client {
                return Ok((t, String::new()));
            }
            count += 1;
        }
        if count >= MAX_TOKENS {
            return Err(StatusCode::CONFLICT);
        }
        let days = request.expires_in_days.unwrap_or(90);
        if !(1..=365).contains(&days) {
            return Err(StatusCode::BAD_REQUEST);
        }
        let mut name = shorten(request.name.as_deref().unwrap_or_default(), 80);
        if name.is_empty() {
            name = format!("Integration key {}", count + 1)
        }
        let value = random_value("msc_")?;
        let now = OffsetDateTime::now_utc();
        let token = Token {
            id: Uuid::new_v4().to_string(),
            owner_user_id: owner.trim().into(),
            scope: scope.into(),
            name,
            token_hash: hash(&value),
            token_prefix: value[..12].to_string(),
            created_at_iso: iso(now),
            expires_at_iso: iso(now + Duration::days(i64::from(days))),
            redirect_uri: redirect.into(),
            oauth_client_id: oauth_client.into(),
            ..Default::default()
        };
        self.db
            .collection::<Token>(Token::COLLECTION)
            .insert_one(&token)
            .await
            .map_err(|_| FAILURE)?;
        Ok((token, value))
    }

    pub async fn revoke(&self, owner: &str, id: &str, scope: &str) -> Result<(), StatusCode> {
        let id = id.trim();
        if owner.is_empty() {
            return Err(StatusCode::UNAUTHORIZED);
        }
        let token = queries::owner_token(self.db, id, owner)
            .await
            .map_err(|_| FAILURE)?
            .filter(|t| scope_of(t) == scope)
            .ok_or(StatusCode::NOT_FOUND)?;
        if token.revoked_at_iso.trim().is_empty() {
            self.db
                .collection::<Token>(Token::COLLECTION)
                .update_one(
                    doc! {"_id":mongo_id::value(id),"ownerUserId":owner},
                    doc! {"$set":{"revokedAtIso":iso(OffsetDateTime::now_utc())}},
                )
                .await
                .map_err(|_| FAILURE)?;
        }
        if let Some(disable) = self.disable_webhooks {
            disable(self.db.clone(), id.into())
                .await
                .map_err(|_| FAILURE)?;
        }
        if scope == MCP {
            Authorizations(self.db)
                .revoke_client(id)
                .await
                .map_err(|_| FAILURE)?;
        }
        Ok(())
    }

    pub async fn authenticate(
        &self,
        secret: &str,
        client: &str,
        address: &str,
        scope: &str,
    ) -> Result<Option<IntegrationClientIdentity>, Error> {
        let secret = secret.trim();
        let client = client.trim().to_ascii_lowercase();
        if !secret.starts_with("msc_") || client.len() != 36 || Uuid::parse_str(&client).is_err() {
            return Ok(None);
        }
        let now = iso(OffsetDateTime::now_utc());
        let client_hash = hash(&client);
        let scopes = if scope == API {
            Bson::Document(doc! {"$in":[null,"",API]})
        } else {
            Bson::String(scope.into())
        };
        let filter = doc! {"tokenHash":hash(secret),"revokedAtIso":{"$in":[null,""]},"expiresAtIso":{"$gt":&now},
        "claimedClientIdHash":{"$in":[null,"",&client_hash]},"scope":scopes};
        let change = doc! {"$set":{"claimedClientIdHash":&client_hash,"lastUsedAtIso":&now}};
        let collection = self.db.collection::<Token>(Token::COLLECTION);
        let Some(t) = collection
            .find_one_and_update(filter, change)
            .return_document(ReturnDocument::After)
            .await?
            .filter(|t| active(t) && scope_of(t) == scope)
        else {
            return Ok(None);
        };
        if t.claimed_at_iso.trim().is_empty() {
            let addr = shorten(address, 64);
            collection
                .update_one(
                    doc! {"_id":mongo_id::value(&t.id),"claimedAtIso":{"$in":[null,""]}},
                    doc! {"$set":{"claimedAtIso":now,"claimedAddress":nullable(&addr)}},
                )
                .await?;
        }
        Ok(Some(IntegrationClientIdentity {
            owner_user_id: t.owner_user_id.trim().into(),
            token_id: t.id,
            client_id: client,
            scope: scope.into(),
            access_mode: Mode::Write,
            grant_id: String::new(),
        }))
    }
}

pub async fn webhook_active(
    db: &mongodb::Database,
    owner: &str,
    token: &str,
) -> mongodb::error::Result<bool> {
    let Some(key) = crate::domain::integrations::repository::queries::owner_token(db, token, owner)
        .await?
        .filter(active)
    else {
        return Ok(false);
    };
    let Some(profile) = super::integration_settings::load_profile(db, owner).await? else {
        return Ok(false);
    };
    Ok(profile.access.effective(token, scope_of(&key) == MCP)
        != crate::domain::integrations::Mode::Blocked)
}
