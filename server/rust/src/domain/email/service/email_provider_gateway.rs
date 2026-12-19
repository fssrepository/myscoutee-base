use super::{
    Subscriptions,
    email_unsubscribe::{recipient_hash, suppressed},
    send_grid_email_provider::send_grid,
};
use crate::{
    common::bootstrap::Error,
    domain::{
        email::{EmailSendRequest, EmailSendResult},
        localization::Cache,
        platform::{EmailSecrets, service::DeploymentSecrets},
    },
};
use mongodb::Database;

pub struct Delivery<S = DeploymentSecrets> {
    pub db: Database,
    pub demo: bool,
    pub labels: Cache,
    pub subscriptions: Subscriptions<S>,
}

pub fn current_provider_key() -> &'static str {
    if std::env::var("EMAIL_PROVIDER")
        .unwrap_or_default()
        .trim()
        .eq_ignore_ascii_case("sendgrid")
    {
        "sendgrid"
    } else {
        "noop"
    }
}
pub(super) fn rejected(message: &str) -> EmailSendResult {
    EmailSendResult {
        error_message: message.into(),
        ..Default::default()
    }
}

impl<S: EmailSecrets + Sync> Delivery<S> {
    pub async fn send_default(&self, q: EmailSendRequest) -> Result<EmailSendResult, Error> {
        self.deliver(
            current_provider_key(),
            q,
            &std::env::var("EMAIL_SENDGRID_API_KEY").unwrap_or_default(),
        )
        .await
    }
    pub(super) async fn deliver(
        &self,
        provider: &str,
        q: EmailSendRequest,
        key: &str,
    ) -> Result<EmailSendResult, Error> {
        let hash = recipient_hash(&q.to_email)?;
        if suppressed(&self.db, &hash).await? {
            return Ok(EmailSendResult::unsubscribed());
        }
        let link = self.subscriptions.link(hash, self.demo).await?;
        let request = self.decorate(q, &link).await?;
        Ok(match provider {
            "sendgrid" => send_grid(&request, key).await,
            "noop" => EmailSendResult {
                accepted: true,
                provider_message_id: format!("noop-{}", uuid::Uuid::new_v4()),
                ..Default::default()
            },
            _ => rejected("Email provider is unavailable."),
        })
    }
}
