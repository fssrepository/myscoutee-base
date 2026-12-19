use crate::common::{anonymize, delete_by_any_field};
use crate::domain::notifications::*;
use mongodb::{
    Database,
    bson::{Document, doc},
    error::Result,
};
pub async fn purge_delivery_data(db: &Database, user: &str) -> Result<()> {
    delete_by_any_field(
        db,
        NotificationOutboxItem::COLLECTION,
        user,
        &["recipientUserIds", "createdUser", "updatedUser"],
    )
    .await?;
    let c = db.collection::<Document>(UserNotification::COLLECTION);
    c.delete_many(doc! {"recipientUserId":user}).await?;
    let filter = doc! {"$or":[{"senderUserId":user},{"payload.senderUserId":user},{"payload.actorUserId":user}]};
    c.update_many(filter,doc!{"$set":{"senderUserId":"deleted-user","title":"Notification from a deleted user","message":"This notification was sent by a deleted user.","payload":{}}}).await?;
    anonymize(
        db,
        UserNotification::COLLECTION,
        user,
        &["createdUser", "updatedUser"],
    )
    .await
}
pub async fn anonymize_rule_authors(db: &Database, user: &str) -> Result<()> {
    anonymize(
        db,
        "notificationRuleConfigs",
        user,
        &["createdUser", "updatedUser"],
    )
    .await
}
