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

#[cfg(test)]
mod tests {
    use super::*;
    use crate::mongo_test::{Mongo, cursor};

    #[tokio::test]
    async fn visibility_looks_up_original_and_preview_and_preserves_deletion() {
        let mongo = Mongo::new(vec![
            cursor("chatMessages", vec![
                doc! {"chatId":"a","deletedAtIso":null},
                doc! {"chatId":"b","deletedAtIso":"2026-01-01T10:00:00Z"},
            ]),
            doc! {"ok":0,"code":13,"errmsg":"denied"},
        ]).await;
        let urls = ["photo".into(), "thumbnail".into()];
        let rows = media_visibility(&mongo.db, &urls).await.unwrap();
        assert_eq!(rows.len(), 2);
        assert_eq!(rows[0].chat_id, "a");
        assert!(rows[0].deleted_at_iso.is_empty());
        assert_eq!(rows[1].chat_id, "b");
        assert_eq!(rows[1].deleted_at_iso, "2026-01-01T10:00:00Z");
        assert!(media_visibility(&mongo.db, &urls).await.is_err());
        let commands = mongo.commands();
        assert_eq!(commands[0].get_document("filter").unwrap(), &doc! {"$or":[
            {"attachments.url":{"$in":["photo","thumbnail"]}},
            {"attachments.previewUrl":{"$in":["photo","thumbnail"]}},
        ]});
        assert_eq!(commands[0].get_document("projection").unwrap(), &doc! {"chatId":1,"deletedAtIso":1});
    }
}
