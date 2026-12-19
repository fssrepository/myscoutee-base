use crate::domain::accounts::*;
use futures_util::TryStreamExt;
use mongodb::{Database, bson::doc, error::Result};
pub async fn purge_for_user(db: &Database, user: &str) -> Result<Option<AccountPurgeJob>> {
    let c = db.collection::<AccountPurgeJob>(AccountPurgeJob::COLLECTION);
    let filter = doc! {"userId":user};
    c.find_one(filter).await
}
pub async fn purges_by_status(db: &Database, statuses: &[String]) -> Result<Vec<AccountPurgeJob>> {
    let c = db.collection::<AccountPurgeJob>(AccountPurgeJob::COLLECTION);
    let filter = doc! {"status":doc!{"$in":statuses}};
    c.find(filter).await?.try_collect().await
}
pub async fn relevant_friendships(db: &Database, users: &[String]) -> Result<Vec<UserFriendship>> {
    let c = db.collection::<UserFriendship>(UserFriendship::COLLECTION);
    let filter =
        doc! {"$or":[doc!{"leftUserId":doc!{"$in":users}},doc!{"rightUserId":doc!{"$in":users}}]};
    c.find(filter).await?.try_collect().await
}
pub async fn login_attempt(db: &Database, attempt: &str) -> Result<Option<UserLoginAudit>> {
    let c = db.collection::<UserLoginAudit>(UserLoginAudit::COLLECTION);
    let filter = doc! {"attemptId":attempt};
    c.find_one(filter).await
}
pub async fn login_audits(db: &Database, user: &str) -> Result<Vec<UserLoginAudit>> {
    let c = db.collection::<UserLoginAudit>(UserLoginAudit::COLLECTION);
    let filter = doc! {"userId":user};
    c.find(filter)
        .sort(doc! {"attemptedAtIso":1})
        .await?
        .try_collect()
        .await
}
pub async fn session_actions(db: &Database, user: &str) -> Result<Vec<UserSessionAction>> {
    let c = db.collection::<UserSessionAction>(UserSessionAction::COLLECTION);
    let filter = doc! {"userId":user};
    c.find(filter)
        .sort(doc! {"createdDate":-1})
        .await?
        .try_collect()
        .await
}
