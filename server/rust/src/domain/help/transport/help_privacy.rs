use crate::{
    common::{
        bootstrap::{Databases, Error},
        transport::{Binding, PrivacyAction},
    },
    domain::help::service,
};
use axum::Router;
pub const PRIVACY: Binding = Binding {
    name: "help-privacy",
    credential: "COMMAND_TOKEN",
};
pub const ANONYMIZE_AUTHORS: PrivacyAction = PrivacyAction {
    binding: PRIVACY,
    path: "/_internal/v1/help/help-privacy/anonymize-authors",
    operation: "anonymize-authors",
};
pub fn routes(db: &Databases) -> Result<Router, Error> {
    Ok(
        Router::new().merge(ANONYMIZE_AUTHORS.routes(db, |db, _, user| async move {
            service::anonymize_authors(&db, &user).await?;
            Ok(())
        })?),
    )
}
