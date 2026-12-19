mod operator_email_configuration;
mod public_email_unsubscribe;
use crate::domain::{accounts::AccountLogin, localization::Cache};
use std::sync::Arc;
pub fn routes(login: Arc<AccountLogin>, labels: [Cache; 2]) -> axum::Router {
    public_email_unsubscribe::routes(login.databases.clone(), labels)
        .merge(operator_email_configuration::routes(login))
}
