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

#[cfg(test)]
mod tests {
    use super::*;
    use crate::mongo_test::Mongo;
    use mongodb::bson::doc;

    #[tokio::test]
    async fn only_creates_sparse_attachment_indexes_and_propagates_errors() {
        let mongo = Mongo::new(vec![
            doc! {"ok": 1},
            doc! {"ok": 0, "code": 13, "errmsg": "denied"},
        ]).await;
        ensure_media_indexes(&mongo.db).await.unwrap();
        assert!(ensure_media_indexes(&mongo.db).await.is_err());
        let commands = mongo.commands();
        assert_eq!(commands.len(), 2);
        for command in commands {
            assert_eq!(command.get_str("createIndexes").unwrap(), "chatMessages");
            let indexes = command.get_array("indexes").unwrap();
            assert_eq!(indexes.len(), 2);
            for field in ["url", "previewUrl"] {
                let key = format!("attachments.{field}");
                let expected = doc! {
                    "name": format!("media_attachments_{field}"), "key": {key: 1}, "sparse": true
                };
                assert!(indexes.iter().any(|index| index.as_document() == Some(&expected)));
            }
        }
    }
}
