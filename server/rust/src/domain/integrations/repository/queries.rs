use crate::domain::integrations::*;
use futures_util::TryStreamExt;
use mongodb::{Database, bson::doc, error::Result};
pub async fn token_by_hash(db: &Database, hash: &str) -> Result<Option<IntegrationToken>> {
    let c = db.collection::<IntegrationToken>(IntegrationToken::COLLECTION);
    let filter = doc! {"tokenHash":hash};
    c.find_one(filter).await
}
pub async fn owner_tokens(db: &Database, owner: &str) -> Result<Vec<IntegrationToken>> {
    let c = db.collection::<IntegrationToken>(IntegrationToken::COLLECTION);
    let filter = doc! {"ownerUserId":owner};
    c.find(filter)
        .sort(doc! {"createdAtIso":-1})
        .await?
        .try_collect()
        .await
}
pub async fn owner_token(db: &Database, id: &str, owner: &str) -> Result<Option<IntegrationToken>> {
    let c = db.collection::<IntegrationToken>(IntegrationToken::COLLECTION);
    let filter = doc! {"_id":crate::common::mongo_id::value(id),"ownerUserId":owner};
    c.find_one(filter).await
}
pub async fn has_subscription(
    db: &Database,
    owner: &str,
    name: &str,
    now: mongodb::bson::DateTime,
) -> Result<bool> {
    let c = db.collection::<McpEventSubscription>(McpEventSubscription::COLLECTION);
    let filter = doc! {"ownerUserId":owner,"enabled":true,"expiresAt":doc!{"$gt":now},"name":name};
    Ok(c.count_documents(filter).limit(1).await? > 0)
}
pub async fn subscriptions(
    db: &Database,
    owner: &str,
    name: &str,
    resource: &str,
    now: mongodb::bson::DateTime,
) -> Result<Vec<McpEventSubscription>> {
    let c = db.collection::<McpEventSubscription>(McpEventSubscription::COLLECTION);
    let filter = doc! {"ownerUserId":owner,"enabled":true,"expiresAt":doc!{"$gt":now},"name":name,"resourceId":resource};
    c.find(filter).await?.try_collect().await
}
pub async fn subscription_count(
    db: &Database,
    owner: &str,
    now: mongodb::bson::DateTime,
) -> Result<u64> {
    let c = db.collection::<McpEventSubscription>(McpEventSubscription::COLLECTION);
    let filter = doc! {"ownerUserId":owner,"enabled":true,"expiresAt":doc!{"$gt":now}};
    c.count_documents(filter).await
}
pub async fn verified_callback(
    db: &Database,
    owner: &str,
    token: &str,
    client: &str,
    callback: &str,
    secret: &str,
    now: mongodb::bson::DateTime,
) -> Result<Option<McpEventSubscription>> {
    let c = db.collection::<McpEventSubscription>(McpEventSubscription::COLLECTION);
    let filter = doc! {"ownerUserId":owner,"tokenId":token,"clientId":client,"callbackUrl":callback,"secretHash":secret,"verifiedUntil":doc!{"$gt":now}};
    c.find_one(filter).await
}
pub async fn clients_since(db: &Database, since: mongodb::bson::DateTime) -> Result<u64> {
    let c = db.collection::<McpOAuthClient>(McpOAuthClient::COLLECTION);
    let filter = doc! {"createdAt":doc!{"$gt":since}};
    c.count_documents(filter).await
}
