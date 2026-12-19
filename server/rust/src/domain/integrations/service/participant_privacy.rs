use crate::common::delete_by_any_field;
use mongodb::{Database, error::Result};

pub trait ParticipantRecords: Send + Sync {
    fn remove_participant_invites(
        &self,
        _db: &Database,
        _user: &str,
    ) -> impl Future<Output = Result<()>> + Send {
        async { Ok(()) }
    }
    fn remove_external_ids(
        &self,
        _db: &Database,
        _user: &str,
    ) -> impl Future<Output = Result<()>> + Send {
        async { Ok(()) }
    }
}
pub async fn purge_participant_data(
    db: &Database,
    user: &str,
    product: &impl ParticipantRecords,
) -> Result<()> {
    if user.trim().is_empty() {
        return Ok(());
    }
    for collection in [
        "integrationTokens",
        "mcpAuthorizations",
        "mcpEventSubscriptions",
        "integrationWebhookDeliveries",
    ] {
        delete_by_any_field(db, collection, user, &["ownerUserId"]).await?;
        if collection == "mcpAuthorizations" {
            product.remove_participant_invites(db, user).await?
        }
    }
    product.remove_external_ids(db, user).await
}
