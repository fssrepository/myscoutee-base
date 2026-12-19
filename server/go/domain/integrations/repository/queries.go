package repository

import (
	"context"
	"time"

	"go.mongodb.org/mongo-driver/v2/bson"
	"go.mongodb.org/mongo-driver/v2/mongo"
	"go.mongodb.org/mongo-driver/v2/mongo/options"

	mongostore "github.com/fssrepository/myscoutee-base/server/go/common/mongo"
	"github.com/fssrepository/myscoutee-base/server/go/domain/integrations/document"
)

func TokenByHash(ctx context.Context, db *mongo.Database, hash string) (*document.IntegrationToken, error) {
	c := db.Collection(document.IntegrationTokenCollection)
	filter := bson.M{"tokenHash": hash}
	return mongostore.One[document.IntegrationToken](c.FindOne(ctx, filter))
}

func OwnerTokens(ctx context.Context, db *mongo.Database, owner string) ([]document.IntegrationToken, error) {
	c := db.Collection(document.IntegrationTokenCollection)
	filter := bson.M{"ownerUserId": owner}
	return mongostore.Find[document.IntegrationToken](ctx, c, filter, options.Find().SetSort(bson.M{"createdAtIso": -1}))
}

func OwnerToken(ctx context.Context, db *mongo.Database, id string, owner string) (*document.IntegrationToken, error) {
	c := db.Collection(document.IntegrationTokenCollection)
	filter := bson.M{"_id": mongostore.MongoID(id), "ownerUserId": owner}
	return mongostore.One[document.IntegrationToken](c.FindOne(ctx, filter))
}

func HasSubscription(ctx context.Context, db *mongo.Database, owner string, name string, now time.Time) (bool, error) {
	c := db.Collection(document.MCPEventSubscriptionCollection)
	filter := bson.M{"ownerUserId": owner, "enabled": true, "expiresAt": bson.M{"$gt": now}, "name": name}
	n, err := c.CountDocuments(ctx, filter, options.Count().SetLimit(1))
	return n > 0, err
}

func Subscriptions(ctx context.Context, db *mongo.Database, owner string, name string, resource string, now time.Time) ([]document.MCPEventSubscription, error) {
	c := db.Collection(document.MCPEventSubscriptionCollection)
	filter := bson.M{"ownerUserId": owner, "enabled": true, "expiresAt": bson.M{"$gt": now}, "name": name, "resourceId": resource}
	return mongostore.Find[document.MCPEventSubscription](ctx, c, filter)
}

func SubscriptionCount(ctx context.Context, db *mongo.Database, owner string, now time.Time) (int64, error) {
	c := db.Collection(document.MCPEventSubscriptionCollection)
	filter := bson.M{"ownerUserId": owner, "enabled": true, "expiresAt": bson.M{"$gt": now}}
	return c.CountDocuments(ctx, filter)
}

func VerifiedCallback(ctx context.Context, db *mongo.Database, owner string, token string, client string, callback string, secret string, now time.Time) (*document.MCPEventSubscription, error) {
	c := db.Collection(document.MCPEventSubscriptionCollection)
	filter := bson.M{"ownerUserId": owner, "tokenId": token, "clientId": client, "callbackUrl": callback, "secretHash": secret, "verifiedUntil": bson.M{"$gt": now}}
	return mongostore.One[document.MCPEventSubscription](c.FindOne(ctx, filter))
}

func ClientsSince(ctx context.Context, db *mongo.Database, since time.Time) (int64, error) {
	c := db.Collection(document.MCPOAuthClientCollection)
	filter := bson.M{"createdAt": bson.M{"$gt": since}}
	return c.CountDocuments(ctx, filter)
}
