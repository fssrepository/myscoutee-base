use crate::domain::help::*;
use futures_util::TryStreamExt;
use mongodb::{Database, bson::doc, error::Result};
pub async fn has_screen(db: &Database, screen: &str) -> Result<bool> {
    let c = db.collection::<HelpCenterGuideField>(HelpCenterGuideField::COLLECTION);
    let filter = doc! {"screenKey":screen};
    Ok(c.count_documents(filter).limit(1).await? > 0)
}
pub async fn guide_fields(db: &Database, screen: &str) -> Result<Vec<HelpCenterGuideField>> {
    let c = db.collection::<HelpCenterGuideField>(HelpCenterGuideField::COLLECTION);
    let filter = doc! {"screenKey":screen};
    c.find(filter)
        .sort(doc! {"order":1})
        .await?
        .try_collect()
        .await
}
