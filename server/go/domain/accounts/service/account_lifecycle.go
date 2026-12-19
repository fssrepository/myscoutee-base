package service

import (
	"context"
	"strings"
	"time"

	"go.mongodb.org/mongo-driver/v2/bson"
	"go.mongodb.org/mongo-driver/v2/mongo"

	store "github.com/fssrepository/myscoutee-base/server/go/common/mongo"
	"github.com/fssrepository/myscoutee-base/server/go/common/redis"
	"github.com/fssrepository/myscoutee-base/server/go/common/util"
	"github.com/fssrepository/myscoutee-base/server/go/domain/accounts/document"
	"github.com/fssrepository/myscoutee-base/server/go/domain/administration/api"
	telemetry "github.com/fssrepository/myscoutee-base/server/go/domain/administration/service"
	jobs "github.com/fssrepository/myscoutee-base/server/go/domain/notifications/service"
)

func RecordSessionAction(ctx context.Context, db *mongo.Database, profile, action, metadata, now string) error {
	profile = strings.TrimSpace(profile)
	if profile == "" {
		return nil
	}
	row := document.UserSessionAction{ID: store.MongoID(bson.NewObjectID().Hex()), SyncKey: util.UUID(), UserID: profile, Action: strings.TrimSpace(action), Metadata: strings.TrimSpace(metadata), CreatedDate: now, CreatedUser: profile, UpdatedDate: now, UpdatedUser: profile}
	_, err := db.Collection(document.UserSessionActionCollection).InsertOne(ctx, row)
	return err
}

type Lifecycle struct {
	Redis    redis.Client
	Observer *StatusObserver
}

func (l Lifecycle) ScheduleDeletion(ctx context.Context, a Accounts, id, source string) (bool, error) {
	id = strings.TrimSpace(id)
	if id == "" {
		return false, nil
	}
	users := a.DB.Collection("users")
	for attempt := 0; attempt < 5; attempt++ {
		current, err := a.FindUser(ctx, id)
		if err != nil || current == nil {
			return false, err
		}
		userID := field(current, "userId")
		previous := ProfileStatus(field(current, "status"), field(current, "profileStatus"))
		fields := bson.M{"status": "D", "profileStatus": "deleted", "deletedAtIso": util.ISO(time.Now()), "accountPurgePendingCounterTracked": true, "profileStatusWork": util.UUID()}
		if previous != "deleted" {
			fields["previousProfileStatus"] = previous
		}
		// Only the writer that changes the tracked flag can increment the pending count.
		before, err := store.One[bson.M](users.FindOneAndUpdate(ctx, bson.M{"_id": current["_id"], "status": current["status"], "profileStatus": current["profileStatus"]}, bson.M{"$set": fields}))
		if err != nil {
			return false, err
		}
		if before == nil {
			continue
		}
		tracked := (*before)["accountPurgePendingCounterTracked"] == true
		for k, v := range fields {
			(*before)[k] = v
		}
		DeliverStatus(ctx, a.DB, a.Demo, *before, l.Observer)
		if !tracked {
			if err = jobs.AdjustPendingCount(ctx, a.DB, nil, "account-purge", 1, "admin.jobs.table.affected"); err != nil {
				return false, err
			}
		}
		if strings.TrimSpace(source) == "" {
			source = "status:D"
		}
		if err = RecordSessionAction(ctx, a.DB, userID, "delete", source, util.ISO(time.Now())); err != nil {
			return false, err
		}
		telemetry.Record(ctx, l.Redis, a.Demo, nil, api.AdminTelemetryEvent{EventKey: "profile.deleted", Domain: "profiles", EntityID: userID, ActorUserID: userID})
		return true, nil
	}
	return false, mongo.ErrNoDocuments
}
