use crate::{
    common::{bootstrap::Error, ensure_named_indexes},
    domain::chat::ChatMessage,
};
use mongodb::Database;
/// Startup creates only the sparse attachment indexes. Seed migrations own the others.
pub async fn ensure_media_indexes(db: &Database) -> Result<(), Error> {
    ensure_named_indexes(
        db,
        ChatMessage::COLLECTION,
        &["media_attachments_url", "media_attachments_previewUrl"],
    )
    .await
}
