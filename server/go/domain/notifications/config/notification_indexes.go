package config

import (
	"context"

	"go.mongodb.org/mongo-driver/v2/bson"
	"go.mongodb.org/mongo-driver/v2/mongo"
	"go.mongodb.org/mongo-driver/v2/mongo/options"
)

func EnsureRules(ctx context.Context, db *mongo.Database) error {
	return EnsureGrouped(ctx, db, "notificationRuleConfigs", "ruleKey", "notification_rule_group_key", "notification_rule_config_rule_key")
}

// Create the scoped constraint before retiring its single-key predecessor.
func EnsureGrouped(ctx context.Context, db *mongo.Database, collection, key, name, previous string) error {
	indexes := db.Collection(collection).Indexes()
	_, err := indexes.CreateOne(ctx, mongo.IndexModel{Keys: bson.D{{Key: "baseGroupId", Value: 1}, {Key: key, Value: 1}}, Options: options.Index().SetName(name).SetUnique(true)})
	if err != nil {
		return err
	}
	list, err := indexes.ListSpecifications(ctx)
	if err != nil {
		return err
	}
	for _, idx := range list {
		if idx.Name == previous {
			return indexes.DropOne(ctx, previous)
		}
	}
	return nil
}
