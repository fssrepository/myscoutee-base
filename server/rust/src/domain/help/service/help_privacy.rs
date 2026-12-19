use crate::domain::help::HelpCenterRevision;
pub async fn anonymize_authors(db: &mongodb::Database, user: &str) -> mongodb::error::Result<()> {
    crate::common::anonymize(db, "helpCenterAudit", user, &["actorUserId"]).await?;
    crate::common::anonymize(
        db,
        HelpCenterRevision::COLLECTION,
        user,
        &["createdUser", "updatedUser"],
    )
    .await
}
