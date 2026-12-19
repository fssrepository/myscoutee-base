use crate::domain::localization::*;
use futures_util::TryStreamExt;
use mongodb::{Database, bson::doc, error::Result};
pub async fn bundle_version(db: &Database, lang: &str) -> Result<Option<I18nBundle>> {
    let c = db.collection::<I18nBundle>(I18nBundle::COLLECTION);
    let filter = doc! {"lang":lang};
    c.find_one(filter).await
}
pub async fn language_messages(db: &Database, lang: &str) -> Result<Vec<I18nMessage>> {
    let c = db.collection::<I18nMessage>(I18nMessage::COLLECTION);
    let filter = doc! {"lang":lang};
    c.find(filter).await?.try_collect().await
}
