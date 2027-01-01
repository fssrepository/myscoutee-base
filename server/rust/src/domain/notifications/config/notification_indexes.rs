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

#[cfg(test)]
mod tests {
    use super::*;
    use crate::mongo_test::{Mongo, cursor};

    #[tokio::test]
    async fn replaces_the_single_rule_key_only_after_the_group_constraint_exists() {
        let collection = "notificationRuleConfigs";
        let previous = "notification_rule_config_rule_key";
        let current = "notification_rule_group_key";
        let ok = doc! {"ok": 1};
        let failure = doc! {"ok": 0, "code": 13, "errmsg": "denied"};
        let scoped = doc! {"name": current, "key": {"baseGroupId": 1, "ruleKey": 1}, "unique": true};
        let old = doc! {"name": previous, "key": {"ruleKey": 1}, "unique": true};
        let listed = cursor(collection, vec![scoped.clone(), old]);
        for (replies, succeeds) in [
            (vec![failure.clone()], false),
            (vec![ok.clone(), failure.clone()], false),
            (vec![ok.clone(), cursor(collection, vec![scoped])], true),
            (vec![ok.clone(), listed.clone(), failure], false),
            (vec![ok.clone(), listed, ok], true),
        ] {
            let count = replies.len();
            let mongo = Mongo::new(replies).await;
            let result = ensure_rules(&mongo.db).await;
            assert_eq!(result.is_ok(), succeeds, "{result:?}");
            let commands = mongo.commands();
            assert_eq!(commands.len(), count);
            assert_eq!(commands[0].get_str("createIndexes").unwrap(), collection);
            let index = commands[0].get_array("indexes").unwrap()[0].as_document().unwrap();
            assert_eq!(index.get_str("name").unwrap(), current);
            assert!(index.get_bool("unique").unwrap());
            assert_eq!(index.get_document("key").unwrap(), &doc! {"baseGroupId": 1, "ruleKey": 1});
            if count > 1 {
                assert_eq!(commands[1].get_str("listIndexes").unwrap(), collection);
            }
            if count == 3 {
                assert_eq!(commands[2].get_str("dropIndexes").unwrap(), collection);
                assert_eq!(commands[2].get_str("index").unwrap(), previous);
            }
        }
    }
}
