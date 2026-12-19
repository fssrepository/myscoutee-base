pub mod help_privacy;

use crate::{
    common::bootstrap::{Databases, Error},
    domain::{
        accounts::{AccountLogin, transport::account_consents::CONSENTS},
        help,
    },
};
use std::sync::Arc;
pub async fn routes(db: &Databases, documents: help::Config) -> Result<axum::Router, Error> {
    let login = Arc::new(AccountLogin::start(db).await?);
    Ok(help::routes(db, documents)
        .merge(help::privacy_consent::remote_routes(
            login,
            CONSENTS.client()?,
        ))
        .merge(help_privacy::routes(db)?))
}
