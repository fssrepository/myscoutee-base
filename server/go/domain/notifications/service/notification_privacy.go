package service

import (
	"context"

	"go.mongodb.org/mongo-driver/v2/bson"
	"go.mongodb.org/mongo-driver/v2/mongo"

	mongostore "github.com/fssrepository/myscoutee-base/server/go/common/mongo"
	"github.com/fssrepository/myscoutee-base/server/go/domain/notifications/document"
)

func PurgeDeliveryData(ctx context.Context, db *mongo.Database, user string) error {
	if err := mongostore.DeleteByAnyField(ctx, db, document.NotificationOutboxItemCollection, user, "recipientUserIds", "createdUser", "updatedUser"); err != nil {
		return err
	}
	c := db.Collection(document.UserNotificationCollection)
	if _, err := c.DeleteMany(ctx, bson.M{"recipientUserId": user}); err != nil {
		return err
	}
	match := bson.M{"$or": bson.A{bson.M{"senderUserId": user}, bson.M{"payload.senderUserId": user}, bson.M{"payload.actorUserId": user}}}
	redaction := bson.M{"senderUserId": "deleted-user", "title": "Notification from a deleted user", "message": "This notification was sent by a deleted user.", "payload": bson.M{}}
	if _, err := c.UpdateMany(ctx, match, bson.M{"$set": redaction}); err != nil {
		return err
	}
	return mongostore.Anonymize(ctx, db, document.UserNotificationCollection, user, "createdUser", "updatedUser")
}

func AnonymizeRuleAuthors(ctx context.Context, db *mongo.Database, user string) error {
	return mongostore.Anonymize(ctx, db, "notificationRuleConfigs", user, "createdUser", "updatedUser")
}
