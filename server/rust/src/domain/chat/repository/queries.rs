use crate::domain::chat::attachment_key;
use crate::domain::chat::*;
use futures_util::TryStreamExt;
use mongodb::{Database, bson::doc, error::Result};
pub async fn active_shares(
    db: &Database,
    chat: &str,
    user: &str,
    kind: &str,
) -> Result<Vec<ChatMessage>> {
    let c = db.collection::<ChatMessage>(ChatMessage::COLLECTION);
    let filter = doc! {"chatId":chat,"senderAvatar.id":user,"deletedAtIso":doc!{"$in":[null,""]},"attachments.type":kind};
    c.find(filter).await?.try_collect().await
}
pub async fn privacy_batch(db: &Database, chat: &str, after: &str) -> Result<Vec<ChatMessage>> {
    db.collection::<ChatMessage>(ChatMessage::COLLECTION)
        .find(doc! {"chatId":chat,"id":{"$gt":after}})
        .sort(doc! {"id":1})
        .limit(100)
        .await?
        .try_collect()
        .await
}

fn history(chat: &str, cutoff: &str) -> mongodb::bson::Document {
    let mut filter = doc! {"chatId":chat};
    if !cutoff.is_empty() {
        filter.insert("sentAtIso", doc! {"$lte":cutoff});
    }
    filter
}

pub async fn message_page(
    db: &Database,
    chat: &str,
    cutoff: &str,
    before: Option<(&str, &str)>,
    skip: u64,
    limit: i64,
) -> Result<Vec<ChatMessage>> {
    let c = db.collection::<ChatMessage>(ChatMessage::COLLECTION);
    let mut filter = history(chat, cutoff);
    if let Some((at, id)) = before {
        filter.extend(doc! {"$or":[{"sentAtIso":{"$lt":at}},{"sentAtIso":at,"id":{"$lt":id}}]});
    }
    c.find(filter)
        .sort(doc! {"sentAtIso":-1,"id":-1})
        .skip(skip)
        .limit(limit)
        .await?
        .try_collect()
        .await
}
pub async fn message_count(db: &Database, chat: &str, cutoff: &str) -> Result<u64> {
    let c = db.collection::<ChatMessage>(ChatMessage::COLLECTION);
    let filter = history(chat, cutoff);
    c.count_documents(filter).await
}
pub async fn target_boundary(
    db: &Database,
    chat: &str,
    cutoff: &str,
    since_iso: &str,
    message_id: &str,
    limit: u64,
) -> Result<Option<ChatMessage>> {
    let c = db.collection::<ChatMessage>(ChatMessage::COLLECTION);
    let mut filter = history(chat, cutoff);
    filter.extend(doc! {"$or":[
        {"sentAtIso":{"$gt":since_iso}},
        {"sentAtIso":since_iso,"id":{"$gt":message_id}}
    ]});
    let newer = c.count_documents(filter.clone()).await?;
    if newer < limit {
        return Ok(None);
    }
    c.find_one(filter)
        .sort(doc! {"sentAtIso":1,"id":1})
        .projection(doc! {"_id":0,"sentAtIso":1,"id":1})
        .skip(newer % limit)
        .await
}
pub async fn message(db: &Database, chat: &str, message: &str) -> Result<Option<ChatMessage>> {
    let c = db.collection::<ChatMessage>(ChatMessage::COLLECTION);
    let filter = doc! {"chatId":chat,"id":message};
    c.find_one(filter).await
}
pub async fn messages(db: &Database, chat: &str, ids: &[String]) -> Result<Vec<ChatMessage>> {
    let c = db.collection::<ChatMessage>(ChatMessage::COLLECTION);
    let filter = doc! {"chatId":chat,"id":doc!{"$in":ids}};
    c.find(filter).await?.try_collect().await
}
pub async fn sharing_attachment(
    db: &Database,
    kind: &str,
    entity: &str,
) -> Result<Vec<ChatMessage>> {
    let c = db.collection::<ChatMessage>(ChatMessage::COLLECTION);
    let filter = doc! {"messageAttachmentKeys":attachment_key(kind,entity)};
    c.find(filter).await?.try_collect().await
}
pub async fn messages_by_sender(db: &Database, user: &str) -> Result<Vec<ChatMessage>> {
    let c = db.collection::<ChatMessage>(ChatMessage::COLLECTION);
    let filter = doc! {"messageSenderUserIds":user.trim()};
    c.find(filter).await?.try_collect().await
}
pub async fn messages_read_by(db: &Database, user: &str) -> Result<Vec<ChatMessage>> {
    let c = db.collection::<ChatMessage>(ChatMessage::COLLECTION);
    let filter = doc! {"messageReadByUserIds":user.trim()};
    c.find(filter).await?.try_collect().await
}
pub async fn messages_reacted_by(db: &Database, user: &str) -> Result<Vec<ChatMessage>> {
    let c = db.collection::<ChatMessage>(ChatMessage::COLLECTION);
    let filter = doc! {"messageReactionUserIds":user.trim()};
    c.find(filter).await?.try_collect().await
}
pub async fn messages_by_poll_voter(db: &Database, user: &str) -> Result<Vec<ChatMessage>> {
    let c = db.collection::<ChatMessage>(ChatMessage::COLLECTION);
    let filter = doc! {"pollVoterUserIds":user.trim()};
    c.find(filter).await?.try_collect().await
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::mongo_test::{Mongo, cursor};

    #[tokio::test]
    async fn lookup_filters_keep_attachments_and_user_activity_separate() {
        let expected = [
            doc! {"chatId":"room","senderAvatar.id":"v","deletedAtIso":{"$in":[null,""]},"attachments.type":"image"},
            doc! {"chatId":"room","id":{"$in":["a","b"]}},
            doc! {"messageAttachmentKeys":"image:Ab"},
            doc! {"messageSenderUserIds":"v"},
            doc! {"messageReadByUserIds":"v"},
            doc! {"messageReactionUserIds":"v"},
            doc! {"pollVoterUserIds":"v"},
        ];
        let mongo = Mongo::new(expected.iter().enumerate().map(|(i, _)|
            cursor("chatMessages", vec![doc! {"id":i.to_string()}])
        ).collect()).await;
        let db = &mongo.db;
        let results = [
            active_shares(db, "room", "v", "image").await,
            messages(db, "room", &["a".into(), "b".into()]).await,
            sharing_attachment(db, " IMAGE ", " Ab ").await,
            messages_by_sender(db, " v ").await,
            messages_read_by(db, " v ").await,
            messages_reacted_by(db, " v ").await,
            messages_by_poll_voter(db, " v ").await,
        ];
        let commands = mongo.commands();
        for (i, result) in results.into_iter().enumerate() {
            assert_eq!(result.unwrap()[0].id, i.to_string());
            assert_eq!(commands[i].get_str("find").unwrap(), "chatMessages");
            assert_eq!(commands[i].get_document("filter").unwrap(), &expected[i]);
        }
    }

    #[tokio::test]
    async fn archived_target_on_first_page_needs_no_boundary_lookup() {
        let mongo = Mongo::new(vec![cursor("chatMessages", vec![doc! {"n":2}])]).await;
        let cutoff = "2026-01-03T08:00:00Z";
        let at = "2026-01-03T07:00:00Z";
        assert!(target_boundary(&mongo.db, "room", cutoff, at, "m", 3).await.unwrap().is_none());
        let commands = mongo.commands();
        assert_eq!(commands.len(), 1);
        assert_eq!(commands[0].get_array("pipeline").unwrap()[0].as_document().unwrap(),
            &doc! {"$match":{"chatId":"room","sentAtIso":{"$lte":cutoff},
                "$or":[{"sentAtIso":{"$gt":at}},{"sentAtIso":at,"id":{"$gt":"m"}}]}});
    }

    #[tokio::test]
    async fn privacy_batch_uses_exclusive_id_and_propagates_read_errors() {
        let mongo = Mongo::new(vec![
            cursor("chatMessages", vec![doc! {"id":"b"}]),
            doc! {"ok":0,"code":13,"errmsg":"offline"},
        ]).await;
        let page = privacy_batch(&mongo.db, "room", "a").await.unwrap();
        assert_eq!(page[0].id, "b");
        assert!(privacy_batch(&mongo.db, "room", &page[0].id).await.is_err());
        let calls = mongo.commands();
        for (call, id) in calls.iter().zip(["a", "b"]) {
            assert_eq!(call.get_document("filter").unwrap(), &doc! {"chatId":"room","id":{"$gt":id}});
            assert_eq!(call.get_document("sort").unwrap(), &doc! {"id":1});
            assert_eq!(call.get_i64("limit").unwrap(), 100);
        }
    }
}
