use super::{
    EmailPurpose, EmailSecrets, EncryptedSecret, OperatorNotificationRecipientsDto,
    ResolvedDeploymentBranding,
};
use crate::common::{
    bootstrap::Error,
    transport::{Principal, Remote, bounded, endpoint},
};
use axum::{Extension, response::Response};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use std::collections::BTreeSet;
pub const EMAILS: &str = "/_internal/v1/platform/administrators/emails";
pub const CLASSIFY: &str = "/_internal/v1/platform/administrators/classify";
pub const AUTH: &str = "/_internal/v1/platform/authentication-mode/firebase-enabled";
pub const BRANDING: &str = "/_internal/v1/platform/branding";
pub const RECIPIENTS: &str = "/_internal/v1/platform/operator-notification-recipients";
pub const ENCRYPT: &str = "/_internal/v1/platform/email-secrets/encrypt";
pub const DECRYPT: &str = "/_internal/v1/platform/email-secrets/decrypt";
pub const SCOPE: &str = "/_internal/v1/platform/job-audience/workspaces";
pub const USER: &str = "/_internal/v1/platform/job-audience/user";
pub const TARGET: &str = "/_internal/v1/platform/job-audience/target";
pub const USERS: &str = "/_internal/v1/platform/job-audience/users";
#[derive(Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct JobContext {
    pub active: bool,
    pub group_id: Option<String>,
}
impl JobContext {
    pub fn valid(&self) -> bool {
        self.group_id
            .as_ref()
            .is_none_or(|s| self.active && bounded(s, 512))
    }
}
pub fn valid_ids(ids: &[String]) -> bool {
    ids.len() <= 4096 && ids.iter().all(|s| bounded(s, 512))
}
pub async fn admin_emails(r: &Remote<'_>) -> Result<Vec<String>, Error> {
    r.read(EMAILS, "platform.admin-emails", 1 << 20).await
}
pub async fn admin_emails_among(
    r: &Remote<'_>,
    emails: &[String],
) -> Result<BTreeSet<String>, Error> {
    if emails.len() > 4096 || emails.iter().any(|s| !bounded(s, 320)) {
        return Err("invalid email list".into());
    }
    if emails.is_empty() {
        return Ok(BTreeSet::new());
    }
    let result: BTreeSet<String> = r
        .post(
            CLASSIFY,
            "platform.admin-classification",
            2 << 20,
            1 << 20,
            &json!({"emails":emails}),
        )
        .await?;
    let requested: BTreeSet<_> = emails.iter().collect();
    if result.iter().any(|v| !requested.contains(v)) {
        return Err("unexpected administrator address".into());
    }
    Ok(result)
}
pub async fn is_admin_email(r: &Remote<'_>, email: &str) -> Result<bool, Error> {
    Ok(admin_emails_among(r, &[email.to_string()])
        .await?
        .contains(email))
}
pub async fn firebase_enabled(r: &Remote<'_>) -> Result<bool, Error> {
    r.read(AUTH, "authentication-mode.read", 16384).await
}
pub async fn branding(r: &Remote<'_>) -> Result<ResolvedDeploymentBranding, Error> {
    let v: Value = r.read(BRANDING, "deployment-branding.read", 16384).await?;
    if v["resolved"] != true
        || !v["value"]["productName"].is_string()
        || !v["value"]["logoUrl"].is_string()
    {
        return Err("invalid deployment branding".into());
    }
    Ok(serde_json::from_value(v["value"].clone())?)
}
pub async fn operator_recipients(
    r: &Remote<'_>,
) -> Result<OperatorNotificationRecipientsDto, Error> {
    let v: Value = r
        .read(RECIPIENTS, "operator-notification-settings.read", 16384)
        .await?;
    if !v["users"].is_array() {
        return Err("missing operator recipients".into());
    }
    Ok(serde_json::from_value(v)?)
}
fn valid_envelope(v: &EncryptedSecret) -> bool {
    bounded(&v.algorithm, 64)
        && bounded(&v.key_id, 256)
        && bounded(&v.nonce, 128)
        && bounded(&v.ciphertext, 300000)
}
#[derive(Deserialize)]
struct Resolved<T> {
    resolved: bool,
    value: Option<T>,
}
impl EmailSecrets for Remote<'_> {
    async fn encrypt_email_secret(
        &self,
        purpose: EmailPurpose,
        plaintext: &str,
    ) -> Result<EncryptedSecret, Error> {
        if plaintext.trim().is_empty() || !bounded(plaintext, 65536) {
            return Err("invalid email secret".into());
        }
        let res: Resolved<EncryptedSecret> = self
            .post(
                ENCRYPT,
                "email-secrets.encrypt",
                1 << 20,
                1 << 20,
                &json!({"purpose":purpose,"plaintext":plaintext}),
            )
            .await?;
        res.value
            .filter(|v| res.resolved && valid_envelope(v))
            .ok_or_else(|| "invalid encrypted secret".into())
    }
    async fn decrypt_email_secret(
        &self,
        purpose: EmailPurpose,
        envelope: Option<&EncryptedSecret>,
    ) -> Result<Option<String>, Error> {
        if envelope.is_some_and(|v| !valid_envelope(v)) {
            return Err("invalid encrypted secret".into());
        }
        let res: Resolved<String> = self
            .post(
                DECRYPT,
                "email-secrets.decrypt",
                1 << 20,
                1 << 20,
                &json!({"purpose":purpose,"envelope":envelope}),
            )
            .await?;
        if !res.resolved || res.value.as_ref().is_some_and(|s| !bounded(s, 65536)) {
            return Err("invalid plaintext".into());
        }
        Ok(res.value)
    }
}
pub fn auth_endpoint(_: Extension<Principal>, value: Result<bool, Error>) -> Response {
    endpoint(value, "AUTHENTICATION_MODE_UNAVAILABLE")
}
pub fn branding_endpoint(
    _: Extension<Principal>,
    value: Result<ResolvedDeploymentBranding, Error>,
) -> Response {
    endpoint(
        value.map(|v| json!({"resolved":true,"value":v})),
        "BRANDING_UNAVAILABLE",
    )
}
pub fn recipients_endpoint(
    _: Extension<Principal>,
    value: Result<OperatorNotificationRecipientsDto, Error>,
) -> Response {
    endpoint(value, "OPERATOR_NOTIFICATION_SETTINGS_UNAVAILABLE")
}
