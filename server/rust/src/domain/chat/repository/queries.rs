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
        .projection(doc! {"sentAtIso":1,"id":1})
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
