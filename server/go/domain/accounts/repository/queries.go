package repository

import (
	"context"

	"go.mongodb.org/mongo-driver/v2/bson"
	"go.mongodb.org/mongo-driver/v2/mongo"
	"go.mongodb.org/mongo-driver/v2/mongo/options"

	mongostore "github.com/fssrepository/myscoutee-base/server/go/common/mongo"
	"github.com/fssrepository/myscoutee-base/server/go/domain/accounts/document"
)

func PurgeForUser(ctx context.Context, db *mongo.Database, user string) (*document.AccountPurgeJob, error) {
	c := db.Collection(document.AccountPurgeJobCollection)
	filter := bson.M{"userId": user}
	return mongostore.One[document.AccountPurgeJob](c.FindOne(ctx, filter))
}

func PurgesByStatus(ctx context.Context, db *mongo.Database, statuses []string) ([]document.AccountPurgeJob, error) {
	c := db.Collection(document.AccountPurgeJobCollection)
	filter := bson.M{"status": bson.M{"$in": statuses}}
	return mongostore.Find[document.AccountPurgeJob](ctx, c, filter)
}

func RelevantFriendships(ctx context.Context, db *mongo.Database, users []string) ([]document.UserFriendship, error) {
	c := db.Collection(document.UserFriendshipCollection)
	filter := bson.M{"$or": bson.A{bson.M{"leftUserId": bson.M{"$in": users}}, bson.M{"rightUserId": bson.M{"$in": users}}}}
	return mongostore.Find[document.UserFriendship](ctx, c, filter)
}

func LoginAttempt(ctx context.Context, db *mongo.Database, attempt string) (*document.UserLoginAudit, error) {
	c := db.Collection(document.UserLoginAuditCollection)
	filter := bson.M{"attemptId": attempt}
	return mongostore.One[document.UserLoginAudit](c.FindOne(ctx, filter))
}

func LoginAudits(ctx context.Context, db *mongo.Database, user string) ([]document.UserLoginAudit, error) {
	c := db.Collection(document.UserLoginAuditCollection)
	filter := bson.M{"userId": user}
	return mongostore.Find[document.UserLoginAudit](ctx, c, filter, options.Find().SetSort(bson.M{"attemptedAtIso": 1}))
}

func SessionActions(ctx context.Context, db *mongo.Database, user string) ([]document.UserSessionAction, error) {
	c := db.Collection(document.UserSessionActionCollection)
	filter := bson.M{"userId": user}
	return mongostore.Find[document.UserSessionAction](ctx, c, filter, options.Find().SetSort(bson.M{"createdDate": -1}))
}
