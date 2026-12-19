use super::{Delivery, Sending, email_provider_gateway::rejected};
use crate::{
    common::{bootstrap::Error, util::iso},
    domain::{
        email::{EmailSendRequest, EmailSendResult},
        platform::{EmailPurpose, EmailSecrets, EncryptedSecret},
    },
};
use axum::http::StatusCode;
use mongodb::{
    Database,
    bson::{self, Document, doc},
    error::{ErrorKind, WriteFailure},
};
use regex::Regex;
use serde::Deserialize;
use serde_json::{Value, json};
use std::sync::LazyLock;
use time::OffsetDateTime;

const COLLECTION: &str = "operatorEmailConfigurations";
static EMAIL: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"^[^\s@]+@[^\s@][^\s@.]*\.[^\s@]+$").unwrap());

#[derive(Deserialize, Default)]
#[serde(default, rename_all = "camelCase")]
struct Configuration {
    revision: i64,
    enabled: bool,
    provider_id: String,
    from_email: String,
    from_name: String,
    credential: Option<EncryptedSecret>,
}

#[derive(Deserialize, Default)]
#[serde(default, rename_all = "camelCase")]
pub struct Save {
    expected_revision: i64,
    enabled: bool,
    provider_id: Option<String>,
    from_email: Option<String>,
    from_name: Option<String>,
    credential: Option<String>,
    clear_credential: bool,
}
async fn load(db: &Database) -> Result<Configuration, Error> {
    Ok(db
        .collection::<Configuration>(COLLECTION)
        .find_one(doc! {"_id":"global"})
        .await?
        .unwrap_or_default())
}
pub async fn snapshot(db: &Database) -> Result<Value, StatusCode> {
    let c = load(db)
        .await
        .map_err(|_| StatusCode::INTERNAL_SERVER_ERROR)?;
    Ok(
        json!({"revision":c.revision,"enabled":c.enabled,"providerId":c.provider_id,"fromEmail":c.from_email,"fromName":c.from_name,"credentialConfigured":c.credential.is_some(),"availableProviders":[{"id":"sendgrid","label":"SendGrid","icon":"mail","palette":"blue"}]}),
    )
}
pub async fn save(
    db: &Database,
    secrets: &impl EmailSecrets,
    q: Save,
) -> Result<Value, StatusCode> {
    let c = load(db)
        .await
        .map_err(|_| StatusCode::INTERNAL_SERVER_ERROR)?;
    if c.revision != q.expected_revision {
        return Err(StatusCode::CONFLICT);
    }
    let id = q.provider_id.as_deref().unwrap_or_default().trim();
    let from = q.from_email.as_deref().unwrap_or_default().trim();
    let name = q.from_name.as_deref().unwrap_or_default().trim();
    let secret = q.credential.as_deref().unwrap_or_default().trim();
    if !matches!(id, "" | "sendgrid")
        || name.encode_utf16().count() > 100
        || from.encode_utf16().count() > 254
        || !from.is_empty() && !EMAIL.is_match(from)
        || secret.encode_utf16().count() > 4096
        || secret.contains(['\n', '\r'])
    {
        return Err(StatusCode::BAD_REQUEST);
    }
    let mut credential = if q.clear_credential || id != c.provider_id {
        None
    } else {
        c.credential
    };
    if !secret.is_empty() {
        credential = Some(
            secrets
                .encrypt_email_secret(EmailPurpose::Provider, secret)
                .await
                .map_err(|_| StatusCode::INTERNAL_SERVER_ERROR)?,
        );
    }
    if q.enabled && (id.is_empty() || from.is_empty() || credential.is_none()) {
        return Err(StatusCode::BAD_REQUEST);
    }
    let fields = doc! {"providerId":id,"enabled":q.enabled,"fromEmail":from,"fromName":name,"credential":bson::to_bson(&credential).map_err(|_|StatusCode::INTERNAL_SERVER_ERROR)?,"updatedAtIso":iso(OffsetDateTime::now_utc())};
    match db
        .collection::<Document>(COLLECTION)
        .update_one(
            doc! {"_id":"global","revision":c.revision},
            doc! {"$inc":{"revision":1i64},"$set":fields},
        )
        .upsert(c.revision == 0)
        .await
    {
        Ok(r) if r.matched_count > 0 || r.upserted_id.is_some() => snapshot(db).await,
        Ok(_) => Err(StatusCode::CONFLICT),
        Err(e) if matches!(e.kind.as_ref(),ErrorKind::Write(WriteFailure::WriteError(w)) if w.code==11000) => {
            Err(StatusCode::CONFLICT)
        }
        Err(_) => Err(StatusCode::INTERNAL_SERVER_ERROR),
    }
}
impl<S: EmailSecrets + Sync> Sending for Delivery<S> {
    async fn enabled(&self) -> Result<bool, Error> {
        let c = load(&self.db).await?;
        Ok(c.enabled && c.credential.is_some())
    }
    async fn send(&self, mut q: EmailSendRequest) -> Result<EmailSendResult, Error> {
        let c = load(&self.db).await?;
        if !c.enabled || c.credential.is_none() {
            return Ok(rejected("Email provider is not configured."));
        }
        if c.provider_id != "sendgrid" {
            return Ok(rejected("Email provider is unavailable."));
        }
        let key = self
            .subscriptions
            .0
            .decrypt_email_secret(EmailPurpose::Provider, c.credential.as_ref())
            .await?
            .ok_or("missing email key")?;
        q.from_name = c.from_name;
        q.from_email = c.from_email.clone();
        q.reply_to = c.from_email;
        self.deliver(&c.provider_id, q, &key).await
    }
}
