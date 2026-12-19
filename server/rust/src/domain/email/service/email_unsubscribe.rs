use super::Links;
use crate::{
    common::{
        bootstrap::{Databases, Error, env_or},
        util::iso,
    },
    domain::platform::{EmailPurpose, EmailSecrets, EncryptedSecret},
};
use base64::{Engine, engine::general_purpose::URL_SAFE_NO_PAD};
use mongodb::{
    Database,
    bson::{Document, doc},
    error::{ErrorKind, WriteFailure},
};
use ring::digest::{SHA256, digest};
use serde::{Deserialize, Serialize};
use url::Url;

const COLLECTION: &str = "emailUnsubscriptions";
pub struct Subscriptions<S>(pub S);
#[derive(Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct Ticket {
    recipient_hash: String,
    mode: String,
}

fn base_url() -> String {
    let prod = env_or("SPRING_PROFILES_ACTIVE", "dev") == "prod";
    std::env::var("EMAIL_BASE_URL")
        .unwrap_or_else(|_| {
            if prod {
                "https://localhost".into()
            } else {
                "http://localhost".into()
            }
        })
        .trim()
        .to_owned()
}
impl<S: Sync> Links for Subscriptions<S> {
    async fn base_url(&self) -> Result<Option<String>, Error> {
        Ok(Some(base_url()))
    }
}
pub fn public_url() -> Result<String, Error> {
    let raw = base_url();
    let url = Url::parse(&raw)?;
    if !matches!(url.scheme(), "http" | "https")
        || url.host().is_none()
        || !url.username().is_empty()
        || url.password().is_some()
        || url.query().is_some()
        || url.fragment().is_some()
        || raw
            .split_once("://")
            .is_none_or(|(_, rest)| rest.split('/').next().unwrap_or_default().contains('@'))
    {
        return Err("invalid email public URL".into());
    }
    Ok(raw.trim_end_matches('/').to_owned())
}
pub(super) fn recipient_hash(email: &str) -> Result<String, Error> {
    let value = email.trim().to_lowercase();
    if value.is_empty() {
        return Err("email recipient is missing".into());
    }
    Ok(hex::encode(digest(&SHA256, value.as_bytes())))
}
pub(super) async fn suppressed(db: &Database, hash: &str) -> Result<bool, Error> {
    Ok(db
        .collection::<Document>(COLLECTION)
        .find_one(doc! {"_id":hash})
        .projection(doc! {"_id":1})
        .await?
        .is_some())
}

impl<S: EmailSecrets> Subscriptions<S> {
    pub async fn link(&self, hash: String, demo: bool) -> Result<String, Error> {
        let ticket = Ticket {
            recipient_hash: hash,
            mode: if demo { "DEMO" } else { "REAL" }.into(),
        };
        let env = self
            .0
            .encrypt_email_secret(EmailPurpose::Unsubscribe, &serde_json::to_string(&ticket)?)
            .await?;
        let token = URL_SAFE_NO_PAD.encode(serde_json::to_vec(&env)?);
        Ok(format!(
            "{}/api/public/email/unsubscribe#token={token}",
            public_url()?
        ))
    }
    async fn decode(&self, token: &str) -> Option<Ticket> {
        if !(20..=2048).contains(&token.len()) {
            return None;
        }
        let env: EncryptedSecret =
            serde_json::from_slice(&URL_SAFE_NO_PAD.decode(token).ok()?).ok()?;
        let plain = self
            .0
            .decrypt_email_secret(EmailPurpose::Unsubscribe, Some(&env))
            .await
            .ok()??;
        let t: Ticket = serde_json::from_str(&plain).ok()?;
        (t.recipient_hash.len() == 64
            && t.recipient_hash
                .bytes()
                .all(|v| v.is_ascii_hexdigit() && !v.is_ascii_uppercase())
            && matches!(t.mode.as_str(), "REAL" | "DEMO"))
        .then_some(t)
    }
    pub async fn apply(
        &self,
        db: &Databases,
        token: &str,
        confirm: bool,
    ) -> Result<Option<bool>, Error> {
        let Some(ticket) = self.decode(token).await else {
            return Ok(None);
        };
        let target = if ticket.mode == "DEMO" {
            &db.demo
        } else {
            &db.real
        };
        let hash = ticket.recipient_hash;
        if confirm {
            let result=target.collection::<Document>(COLLECTION).update_one(doc!{"_id":&hash},doc!{"$setOnInsert":{"unsubscribedAtIso":iso(time::OffsetDateTime::now_utc())}}).upsert(true).await;
            match result {
                Ok(_) => return Ok(Some(true)),
                Err(e) if matches!(e.kind.as_ref(),ErrorKind::Write(WriteFailure::WriteError(w)) if w.code==11000) =>
                    {}
                Err(e) => return Err(e.into()),
            }
        }
        Ok(Some(suppressed(target, &hash).await?))
    }
}
