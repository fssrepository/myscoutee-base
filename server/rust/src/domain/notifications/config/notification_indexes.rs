use mongodb::{
    Database, IndexModel,
    bson::{Document, doc},
    options::IndexOptions,
};
pub async fn ensure_rules(db: &Database) -> mongodb::error::Result<()> {
    ensure_grouped(
        db,
        "notificationRuleConfigs",
        "ruleKey",
        "notification_rule_group_key",
        "notification_rule_config_rule_key",
    )
    .await
}

// Create the scoped constraint before retiring its single-key predecessor.
pub async fn ensure_grouped(
    db: &Database,
    collection: &str,
    key: &str,
    name: &str,
    previous: &str,
) -> mongodb::error::Result<()> {
    let target = db.collection::<Document>(collection);
    let index = IndexModel::builder()
        .keys(doc! {"baseGroupId":1,key:1})
        .options(
            IndexOptions::builder()
                .name(name.to_owned())
                .unique(true)
                .build(),
        )
        .build();
    target.create_index(index).await?;
    if target
        .list_index_names()
        .await?
        .iter()
        .any(|id| id == previous)
    {
        target.drop_index(previous).await?;
    }
    Ok(())
}
