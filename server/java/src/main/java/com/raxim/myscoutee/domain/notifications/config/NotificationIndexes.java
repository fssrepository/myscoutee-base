package com.raxim.myscoutee.domain.notifications.config;

import org.bson.Document;
import com.mongodb.client.MongoDatabase;
import com.mongodb.client.model.IndexOptions;

public final class NotificationIndexes {
    private NotificationIndexes() {}

    public static void rules(MongoDatabase database) {
        grouped(database, "notificationRuleConfigs", "ruleKey",
                "notification_rule_group_key", "notification_rule_config_rule_key");
    }

    /** Keep the existing unique constraint until the replacement exists. */
    public static void grouped(MongoDatabase database, String collectionName, String key,
            String indexName, String previousName) {
        var collection = database.getCollection(collectionName);
        collection.createIndex(new Document("baseGroupId", 1).append(key, 1),
                new IndexOptions().name(indexName).unique(true));
        for (var index : collection.listIndexes()) {
            if (previousName.equals(index.getString("name"))) {
                collection.dropIndex(previousName);
                break;
            }
        }
    }
}
