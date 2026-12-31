package repository

import (
	"context"
	"crypto/sha256"
	"errors"
	"fmt"
	"strconv"
	"time"

	store "github.com/fssrepository/myscoutee-base/server/go/common/mongo"
	"github.com/fssrepository/myscoutee-base/server/go/common/util"
	"github.com/fssrepository/myscoutee-base/server/go/domain/chat/api"
	"go.mongodb.org/mongo-driver/v2/bson"
	"go.mongodb.org/mongo-driver/v2/mongo"
	"go.mongodb.org/mongo-driver/v2/mongo/options"
)

const ContactOperations = "contactAccessOperations"

type ContactOperation struct {
	ID             string      `bson:"_id"`
	PairID         string      `bson:"pairId"`
	Actor          string      `bson:"actor"`
	Target         string      `bson:"target"`
	Workspace      *string     `bson:"workspace"`
	PreviousStatus string      `bson:"previousStatus,omitempty"`
	Change         api.Change  `bson:"change"`
	Receipt        *api.Change `bson:"receipt"`
	Lease          string      `bson:"lease"`
	State          string      `bson:"state"`
	Attempts       int         `bson:"attempts"`
}

func EnsureContactAccessIndexes(ctx context.Context, db *mongo.Database) error {
	_, err := db.Collection(ContactOperations).Indexes().CreateMany(ctx, []mongo.IndexModel{
		{Keys: bson.D{{Key: "state", Value: 1}, {Key: "nextAttemptAt", Value: 1}}},
		{Keys: bson.D{{Key: "pairId", Value: 1}, {Key: "state", Value: 1}}},
		{Keys: bson.D{{Key: "actor", Value: 1}}}, {Keys: bson.D{{Key: "target", Value: 1}}},
	})
	return err
}
func contactHash(value string) string { return fmt.Sprintf("%x", sha256.Sum256([]byte(value))) }

// Spring's Mongo converter maps the nested record's id to _id.
func contactRecord(v api.Change) bson.M {
	record := bson.M{"_id": v.ID, "leftUserId": v.LeftUserID, "rightUserId": v.RightUserID, "requestedBy": v.RequestedBy, "status": v.Status, "requestedAtIso": v.RequestedAtISO}
	if v.Message != "" {
		record["message"] = v.Message
	}
	if v.GroupChatID != "" {
		record["groupChatId"] = v.GroupChatID
	}
	if v.DecidedAtISO != nil {
		record["decidedAtIso"] = *v.DecidedAtISO
	}
	if v.Version != nil {
		record["version"] = *v.Version
	}
	return record
}

func AcceptContact(ctx context.Context, db *mongo.Database, actor, target string, workspace any, previousStatus string, draft api.Change) (*ContactOperation, error) {
	v := "null"
	if draft.Version != nil {
		v = strconv.FormatInt(*draft.Version, 10)
	}
	id := contactHash(draft.ID + "@" + v)
	change := contactRecord(draft)
	now := time.Now()
	data := bson.M{"pairId": draft.ID, "actor": actor, "target": target, "workspace": workspace, "change": change, "state": "pending", "attempts": 0, "nextAttemptAt": now, "acceptedAt": now}
	// A retry may run after the permission itself has already been updated.
	if previousStatus != "" {
		data["previousStatus"] = previousStatus
	}
	var op ContactOperation
	err := db.Collection(ContactOperations).FindOneAndUpdate(ctx, bson.M{"_id": id}, bson.M{"$setOnInsert": data}, options.FindOneAndUpdate().SetUpsert(true).SetReturnDocument(options.After)).Decode(&op)
	if err != nil {
		return nil, err
	}
	if op.Actor != actor || op.Target != target || op.Change.Status != draft.Status || op.Change.RequestedBy != draft.RequestedBy || !sameValue(op.Change.Version, draft.Version) || op.Group() != workspace {
		return nil, ErrContactConflict
	}
	return &op, nil
}
func (op ContactOperation) Group() any {
	if op.Workspace != nil {
		return *op.Workspace
	}
	return nil
}
func sameValue[T comparable](a, b *T) bool {
	return a == nil && b == nil || a != nil && b != nil && *a == *b
}

var ErrContactConflict = errors.New("competing contact decision")

func contactLease(now time.Time) bson.A {
	return bson.A{bson.M{"leaseUntil": nil}, bson.M{"leaseUntil": bson.M{"$lte": now}}}
}
func PendingContacts(ctx context.Context, db *mongo.Database, pair string) ([]ContactOperation, error) {
	q := bson.M{"state": "pending"}
	key := "acceptedAt"
	if pair != "" {
		q["pairId"] = pair
	} else {
		now := time.Now()
		key = "nextAttemptAt"
		q[key] = bson.M{"$lte": now}
		q["$or"] = contactLease(now)
	}
	return store.Find[ContactOperation](ctx, db.Collection(ContactOperations), q, options.Find().SetSort(bson.D{{Key: key, Value: 1}}).SetLimit(20))
}
func ClaimContact(ctx context.Context, db *mongo.Database, id string) (*ContactOperation, error) {
	now := time.Now()
	c := db.Collection(ContactOperations)
	op, err := store.One[ContactOperation](c.FindOneAndUpdate(ctx, bson.M{"_id": id, "state": "pending", "$or": contactLease(now)}, bson.M{"$set": bson.M{"lease": util.UUID(), "leaseUntil": now.Add(time.Minute)}}, options.FindOneAndUpdate().SetReturnDocument(options.After)))
	if err == nil && op == nil {
		return store.One[ContactOperation](c.FindOne(ctx, bson.M{"_id": id, "state": "complete"}))
	}
	return op, err
}

func (op ContactOperation) update(ctx context.Context, db *mongo.Database, changes bson.M) error {
	result, err := db.Collection(ContactOperations).UpdateOne(ctx, bson.M{"_id": op.ID, "state": "pending", "lease": op.Lease}, changes)
	if err == nil && result.MatchedCount != 1 {
		return errors.New("contact operation lease changed")
	}
	return err
}
func (op ContactOperation) Remember(ctx context.Context, db *mongo.Database, receipt api.Change) error {
	record := contactRecord(receipt)
	return op.update(ctx, db, bson.M{"$set": bson.M{"receipt": record}})
}
func (op ContactOperation) Finish(ctx context.Context, db *mongo.Database, status int) error {
	unset := bson.M{"lease": "", "leaseUntil": ""}
	if status == 200 {
		unset["lastFailure"] = ""
		return op.update(ctx, db, bson.M{"$set": bson.M{"state": "complete", "completedAt": time.Now()}, "$unset": unset})
	}
	state, reason := "pending", "RETRYABLE"
	if status == 409 {
		state, reason = "conflict", "OWNER_CONFLICT"
	}
	delay := min(300, 5<<min(6, max(0, op.Attempts)))
	return op.update(ctx, db, bson.M{"$set": bson.M{"state": state, "lastFailure": reason, "nextAttemptAt": time.Now().Add(time.Duration(delay) * time.Second)}, "$inc": bson.M{"attempts": 1}, "$unset": unset})
}

func newerContactVersion(field string, version int64) bson.M {
	return bson.M{"$lt": bson.A{bson.M{"$ifNull": bson.A{"$" + field, int64(-1)}}, version}}
}
func (op ContactOperation) ApplyAccounts(ctx context.Context, db *mongo.Database, v api.Change) error {
	if v.Version == nil {
		return errors.New("missing contact version")
	}
	version := *v.Version
	key := contactHash(op.PairID)
	owner := op.Actor
	if v.RequestedBy == op.Actor {
		owner = op.Target
	}
	before := api.ContactBucket(op.PreviousStatus, v.RequestedBy, owner)
	after := api.ContactBucket(v.Status, v.RequestedBy, owner)
	delta := 0
	if before == "requests" {
		delta--
	}
	if after == "requests" {
		delta++
	}
	if delta == 0 {
		return nil
	}
	field := "contactPermissionCounterVersions." + key
	users := db.Collection("users")
	count := bson.M{"$max": bson.A{0, bson.M{"$add": bson.A{bson.M{"$ifNull": bson.A{"$contactRequestsPending", 0}}, delta}}}}
	res, err := users.UpdateOne(ctx, bson.M{"userId": owner, "$expr": newerContactVersion(field, version)}, bson.A{bson.M{"$set": bson.M{"contactRequestsPending": count, field: version}}})
	if err != nil {
		return err
	}
	if res.MatchedCount == 0 {
		if err := users.FindOne(ctx, bson.M{"userId": owner}, options.FindOne().SetProjection(bson.M{"_id": 1})).Err(); err != nil {
			return err
		}
	}
	return nil
}

func NextContact(ctx context.Context, db *mongo.Database) (time.Time, error) {
	zero := time.Unix(0, 0)
	due := bson.M{"$max": bson.A{bson.M{"$ifNull": bson.A{"$nextAttemptAt", zero}}, bson.M{"$ifNull": bson.A{"$leaseUntil", zero}}}}
	rows, err := db.Collection(ContactOperations).Aggregate(ctx, bson.A{bson.M{"$match": bson.M{"state": "pending"}}, bson.M{"$project": bson.M{"due": due}}, bson.M{"$sort": bson.M{"due": 1}}, bson.M{"$limit": 1}})
	if err != nil {
		return time.Time{}, err
	}
	defer rows.Close(ctx)
	if !rows.Next(ctx) {
		return time.Time{}, rows.Err()
	}
	var row struct {
		Due time.Time `bson:"due"`
	}
	if err := rows.Decode(&row); err != nil {
		return time.Time{}, err
	}
	if minTime := time.Now().Add(5 * time.Second); row.Due.Before(minTime) {
		return minTime, nil
	}
	return row.Due, nil
}
