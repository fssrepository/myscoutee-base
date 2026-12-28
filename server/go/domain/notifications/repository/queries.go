package repository

import (
	"context"

	"go.mongodb.org/mongo-driver/v2/bson"
	"go.mongodb.org/mongo-driver/v2/mongo"
	"go.mongodb.org/mongo-driver/v2/mongo/options"

	mongostore "github.com/fssrepository/myscoutee-base/server/go/common/mongo"
	"github.com/fssrepository/myscoutee-base/server/go/domain/notifications/document"
)

func CollapsedSince(ctx context.Context, db *mongo.Database, key string, statuses []string, sinceISO string) (*document.NotificationOutboxItem, error) {
	c := db.Collection(document.NotificationOutboxItemCollection)
	filter := bson.M{"collapseKey": key, "status": bson.M{"$in": statuses}, "createdDate": bson.M{"$gte": sinceISO}}
	return mongostore.One[document.NotificationOutboxItem](c.FindOne(ctx, filter, options.FindOne().SetSort(bson.M{"createdDate": 1})))
}

func OutboxCount(ctx context.Context, db *mongo.Database, status string) (int64, error) {
	c := db.Collection(document.NotificationOutboxItemCollection)
	filter := bson.M{"status": status}
	return c.CountDocuments(ctx, filter)
}

func GroupOutboxCount(ctx context.Context, db *mongo.Database, group string, status string) (int64, error) {
	c := db.Collection(document.NotificationOutboxItemCollection)
	filter := bson.M{"baseGroupId": group, "status": status}
	return c.CountDocuments(ctx, filter)
}

func RecipientNotification(ctx context.Context, db *mongo.Database, id string, recipient string) (*document.UserNotification, error) {
	c := db.Collection(document.UserNotificationCollection)
	filter := bson.M{"_id": mongostore.MongoID(id), "recipientUserId": recipient, "hiddenByBlock": bson.M{"$ne": true}}
	return mongostore.One[document.UserNotification](c.FindOne(ctx, filter))
}

func DeleteNotifications(ctx context.Context, db *mongo.Database, recipient string) (int64, error) {
	c := db.Collection(document.UserNotificationCollection)
	filter := bson.M{"recipientUserId": recipient}
	v, err := c.DeleteMany(ctx, filter)
	if err != nil {
		return 0, err
	}
	return v.DeletedCount, nil
}
