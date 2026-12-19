use crate::{
    common::{bootstrap::Error, ensure_named_indexes},
    domain::media::document::MediaDeletion,
};
use mongodb::Database;

pub async fn ensure_deletion_indexes(
    db: &Database,
    separate_retry_queue: bool,
) -> Result<(), Error> {
    let mut names = vec!["media_deletion_due_v1"];
    if separate_retry_queue {
        names.extend(["media_deletion_retry_batch", "media_deletion_handoff_due"])
    }
    ensure_named_indexes(db, MediaDeletion::COLLECTION, &names).await
}
