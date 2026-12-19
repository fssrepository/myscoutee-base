use crate::{
    common::{
        bootstrap::{Databases, Error},
        transport::{Binding, PrivacyAction},
    },
    domain::notifications::service::notification_privacy as service,
};
use axum::Router;
pub const PRIVACY: Binding = Binding {
    name: "notification-privacy",
    credential: "COMMAND_TOKEN",
};
pub const PURGE_DELIVERY_DATA: PrivacyAction = PrivacyAction {
    binding: PRIVACY,
    path: "/_internal/v1/notifications/notification-privacy/purge-delivery-data",
    operation: "purge-delivery-data",
};
pub const ANONYMIZE_RULE_AUTHORS: PrivacyAction = PrivacyAction {
    binding: PRIVACY,
    path: "/_internal/v1/notifications/notification-privacy/anonymize-rule-authors",
    operation: "anonymize-rule-authors",
};
pub fn routes(db: &Databases) -> Result<Router, Error> {
    Ok(Router::new()
        .merge(PURGE_DELIVERY_DATA.routes(db, |db, _, user| async move {
            service::purge_delivery_data(&db, &user).await?;
            Ok(())
        })?)
        .merge(ANONYMIZE_RULE_AUTHORS.routes(db, |db, _, user| async move {
            service::anonymize_rule_authors(&db, &user).await?;
            Ok(())
        })?))
}
