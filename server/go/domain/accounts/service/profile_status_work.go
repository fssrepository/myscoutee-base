package service

import (
	"context"
	"log"
	"time"

	"go.mongodb.org/mongo-driver/v2/bson"
	"go.mongodb.org/mongo-driver/v2/mongo"
	"go.mongodb.org/mongo-driver/v2/mongo/options"

	"github.com/fssrepository/myscoutee-base/server/go/common/bootstrap"
	config "github.com/fssrepository/myscoutee-base/server/go/common/config/mongo"
	store "github.com/fssrepository/myscoutee-base/server/go/common/mongo"
)

type StatusObserver struct {
	Changed func(context.Context, *mongo.Database, bson.M) error
	Support func(context.Context, *mongo.Database, bool, bson.M, bson.M) error
}

func DeliverStatus(ctx context.Context, db *mongo.Database, demo bool, user bson.M, observer *StatusObserver) bool {
	if user["profileStatusWork"] == nil {
		return true
	}
	if observer != nil && observer.Changed != nil && observer.Changed(ctx, db, user) != nil {
		log.Print("Profile status propagation remains pending")
		return false
	}
	work, _ := user["profileSupportWork"].(bson.A)
	for _, raw := range work {
		message, ok := raw.(bson.M)
		if !ok || observer == nil || observer.Support == nil || field(message, "id") == "" || observer.Support(ctx, db, demo, user, message) != nil {
			return false
		}
		if _, err := db.Collection("users").UpdateOne(ctx, bson.M{"userId": user["userId"]}, bson.M{"$pull": bson.M{"profileSupportWork": bson.M{"id": message["id"]}}}); err != nil {
			return false
		}
	}
	_, err := db.Collection("users").UpdateOne(ctx, bson.M{"userId": user["userId"], "profileStatusWork": user["profileStatusWork"]}, bson.M{"$unset": bson.M{"profileStatusWork": 1}})
	return err == nil
}

func WatchProfileStatus(databases bootstrap.Databases, observer *StatusObserver) {
	for db, changes := range databases.Changes {
		changes.Watch(profileStatusSubscription(db, db == databases.Demo && db != databases.Real, observer))
	}
}

func profileStatusSubscription(db *mongo.Database, demo bool, observer *StatusObserver) config.Subscription {
	return config.Subscription{Name: "ProfileStatusWork", Collections: []string{"users"}, Fields: []string{"profileStatusWork"}, Run: func(ctx context.Context) (time.Time, error) {
		pending := bson.M{"profileStatusWork": bson.M{"$exists": true, "$ne": nil}}
		users, err := store.Find[bson.M](ctx, db.Collection("users"), pending, options.Find().SetLimit(20))
		if err != nil {
			return time.Time{}, err
		}
		retry := len(users) == 20
		for _, user := range users {
			if !DeliverStatus(ctx, db, demo, user, observer) {
				retry = true
			}
		}
		if retry {
			return time.Now().Add(10 * time.Second), nil
		}
		return time.Time{}, nil
	}}
}
