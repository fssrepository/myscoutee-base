use crate::domain::chat::*;

use futures_util::TryStreamExt;
use mongodb::{Database, bson::doc};
pub async fn media_visibility(
    db: &Database,
    urls: &[String],
) -> mongodb::error::Result<Vec<ChatMessageMediaVisibilityDto>> {
    db.collection::<ChatMessageMediaVisibilityDto>(ChatMessage::COLLECTION)
        .find(
            doc! {"$or":[{"attachments.url":{"$in":urls}},{"attachments.previewUrl":{"$in":urls}}]},
        )
        .projection(doc! {"chatId":1,"deletedAtIso":1})
        .await?
        .try_collect()
        .await
}
