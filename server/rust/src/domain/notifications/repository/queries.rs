use crate::domain::notifications::*;
use mongodb::{Database, bson::doc, error::Result};
pub async fn collapsed_since(
    db: &Database,
    key: &str,
    statuses: &[String],
    since_iso: &str,
) -> Result<Option<NotificationOutboxItem>> {
    let c = db.collection::<NotificationOutboxItem>(NotificationOutboxItem::COLLECTION);
    let filter =
        doc! {"collapseKey":key,"status":doc!{"$in":statuses},"createdDate":doc!{"$gte":since_iso}};
    c.find_one(filter).sort(doc! {"createdDate":1}).await
}
pub async fn outbox_count(db: &Database, status: &str) -> Result<u64> {
    let c = db.collection::<NotificationOutboxItem>(NotificationOutboxItem::COLLECTION);
    let filter = doc! {"status":status};
    c.count_documents(filter).await
}
pub async fn group_outbox_count(db: &Database, group: &str, status: &str) -> Result<u64> {
    let c = db.collection::<NotificationOutboxItem>(NotificationOutboxItem::COLLECTION);
    let filter = doc! {"baseGroupId":group,"status":status};
    c.count_documents(filter).await
}
pub async fn recipient_notification(
    db: &Database,
    id: &str,
    recipient: &str,
) -> Result<Option<UserNotification>> {
    let c = db.collection::<UserNotification>(UserNotification::COLLECTION);
    let filter = doc! {"_id":crate::common::mongo_id::value(id),"recipientUserId":recipient,"hiddenByBlock":{"$ne":true}};
    c.find_one(filter).await
}
pub async fn delete_notifications(db: &Database, recipient: &str) -> Result<u64> {
    let c = db.collection::<UserNotification>(UserNotification::COLLECTION);
    let filter = doc! {"recipientUserId":recipient,"hiddenByBlock":{"$ne":true}};
    Ok(c.delete_many(filter).await?.deleted_count)
}
