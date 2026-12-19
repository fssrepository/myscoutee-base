use super::notification_outbox::Outbox;
use crate::{
    common::{bootstrap::Error, distinct_ids},
    domain::{
        accounts::repository::notification_profiles::role_recipients,
        notifications::{NotificationDelivery, NotificationIntent},
        platform::{Runtime, Settings},
    },
};
use std::collections::{BTreeMap, HashSet};

pub struct RolePublisher<'a> {
    pub outbox: Outbox<'a>,
    pub config: &'a Runtime,
    pub settings: &'a Settings,
}

#[derive(Default)]
pub struct RoleEvent<'a> {
    pub kind: &'a str,
    pub id: &'a str,
    pub title: &'a str,
    pub body: &'a str,
    pub operators: bool,
    pub admins: bool,
    pub operator_target: &'a str,
    pub admin_target: &'a str,
    pub parameters: BTreeMap<String, String>,
}

impl RolePublisher<'_> {
    pub async fn publish(&self, e: RoleEvent<'_>) -> Result<(), Error> {
        if e.id.trim().is_empty() {
            return Ok(());
        }
        let mut emails = Vec::new();
        if e.operators {
            let settings = self.config.operator_notification_recipients();
            emails.extend(
                settings
                    .users
                    .into_iter()
                    .chain([settings.bootstrap_email])
                    .map(|s| s.trim().to_lowercase()),
            );
        }
        if e.admins {
            emails.extend(
                self.settings
                    .admin_emails_among(&self.settings.admin_emails()),
            );
        }
        let recipients = role_recipients(
            self.outbox.db,
            &distinct_ids(emails.iter().map(String::as_str)),
        )
        .await?;
        let mut admins = HashSet::new();
        if e.admins {
            let selected = distinct_ids(recipients.iter().map(|u| u.email.as_str()));
            admins.extend(self.settings.admin_emails_among(&selected));
        }
        for user in recipients {
            let (entity, scope, mut path, target) = if e.operators && user.operator {
                (
                    "operator",
                    "app-admin:operator",
                    "/operator".to_owned(),
                    e.operator_target,
                )
            } else if e.admins && !user.email.is_empty() && admins.contains(&user.email) {
                (
                    "app-admin",
                    "app-admin",
                    "/admin".to_owned(),
                    e.admin_target,
                )
            } else {
                continue;
            };
            let mut payload = e.parameters.clone();
            payload.insert(
                "notification_title_key".into(),
                format!("notification.kind.{}.title", e.kind),
            );
            payload.insert(
                "notification_message_key".into(),
                format!("notification.kind.{}.message", e.kind),
            );
            payload.insert("notification_tone".into(), "info".into());
            if !target.is_empty() {
                payload.insert("roleTarget".into(), target.into());
                path.push_str(&format!("?notificationTarget={target}"));
            }
            let op = format!("role:{}:{}:{}", e.kind, e.id, user.user_id);
            self.outbox
                .enqueue_once(
                    &op,
                    &NotificationIntent {
                        r#type: e.kind.into(),
                        entity_type: entity.into(),
                        entity_id: e.id.into(),
                        recipient_scope: scope.into(),
                        recipient_user_ids: vec![user.user_id],
                        title: e.title.into(),
                        body: e.body.into(),
                        click_url: path,
                        tag: format!("{}-{}", e.kind, e.id),
                        payload,
                        ..Default::default()
                    },
                )
                .await?;
        }
        Ok(())
    }
}
