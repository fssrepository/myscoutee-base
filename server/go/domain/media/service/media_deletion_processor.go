package service

import (
	"context"
	"errors"
	"strings"
	"time"

	"go.mongodb.org/mongo-driver/v2/bson"
	"go.mongodb.org/mongo-driver/v2/mongo"
	"go.mongodb.org/mongo-driver/v2/mongo/options"

	store "github.com/fssrepository/myscoutee-base/server/go/common/mongo"
	"github.com/fssrepository/myscoutee-base/server/go/common/util"
	"github.com/fssrepository/myscoutee-base/server/go/domain/media/api"
	"github.com/fssrepository/myscoutee-base/server/go/domain/media/document"
)

const DeletionBatchSize = 100
const MaxDeletionAttempts = 3

type MediaDeletionProcessor struct {
	DB                 *mongo.Database
	Store              ObjectStore
	SeparateRetryQueue bool
}

func deletionKeys(refs []string) ([]string, error) {
	var keys []string
	for _, ref := range refs {
		key := api.ExtractKey(ref)
		if !api.ValidKey(key) {
			return nil, errors.New("invalid managed media reference")
		}
		group := api.ImageGroup(key)
		if group == "" {
			keys = append(keys, key)
			continue
		}
		keys = append(keys, group+"/original")
		for _, v := range variants {
			keys = append(keys, group+"/"+v.name)
		}
	}
	return util.DistinctIDs(keys), nil
}

func (p MediaDeletionProcessor) Enqueue(ctx context.Context, group *string, refs []string) error {
	if len(refs) == 0 || len(refs) > DeletionBatchSize || group != nil && (strings.TrimSpace(*group) == "" || util.Length(*group) > 512) {
		return errors.New("invalid media deletion batch")
	}
	keys, err := deletionKeys(refs)
	if err != nil {
		return err
	}
	scope := "null"
	if group != nil {
		scope = *group
	}
	now := time.Now()
	writes := make([]mongo.WriteModel, 0, len(keys))
	for _, key := range keys {
		// Stable receipt identity shared with Java.
		id := util.ReceiptID(scope + "\n" + key)
		item := bson.M{"baseGroupId": group, "key": key, "createdAt": now, "nextAttemptAt": now, "attempts": 0, "status": "pending"}
		writes = append(writes, mongo.NewUpdateOneModel().SetFilter(bson.M{"_id": id}).SetUpdate(bson.M{"$setOnInsert": item}).SetUpsert(true))
	}
	_, err = p.DB.Collection(document.MediaDeletions).BulkWrite(ctx, writes, options.BulkWrite().SetOrdered(false))
	return err
}

type DeletionResult struct{ Deleted, Failed int }

func permanentDeletionError(code string) bool {
	switch code {
	case "AccessDenied", "InvalidAccessKeyId", "SignatureDoesNotMatch", "InvalidArgument", "InvalidRequest", "InvalidBucketName", "NoSuchBucket", "MethodNotAllowed", "HTTP_400", "HTTP_401", "HTTP_403", "HTTP_404", "HTTP_405":
		return true
	}
	return false
}

func (p MediaDeletionProcessor) Process(ctx context.Context, group *string, now time.Time, batchID, started string) (DeletionResult, error) {
	if p.Store == nil {
		return DeletionResult{}, errors.New("media storage is unavailable")
	}
	c := p.DB.Collection(document.MediaDeletions)
	expired := bson.M{"baseGroupId": group, "status": "processing", "attempts": bson.M{"$gte": MaxDeletionAttempts}, "nextAttemptAt": bson.M{"$lte": now}}
	if _, err := c.UpdateMany(ctx, expired, bson.M{"$set": bson.M{"status": "failed", "lastError": "OutcomeUnknown"}, "$unset": bson.M{"nextAttemptAt": "", "claim": ""}}); err != nil {
		return DeletionResult{}, err
	}
	due := bson.M{"baseGroupId": group, "attempts": bson.M{"$lt": MaxDeletionAttempts}}
	if batchID != "" {
		due["retryTaskId"] = batchID
		due["status"] = bson.M{"$in": bson.A{"retry", "processing"}}
		due["$or"] = bson.A{bson.M{"status": "retry"}, bson.M{"nextAttemptAt": bson.M{"$lte": now}}}
	} else {
		due["nextAttemptAt"] = bson.M{"$lte": now}
		due["status"] = "pending"
		if !p.SeparateRetryQueue {
			due["status"] = bson.M{"$in": bson.A{"pending", "retry", "processing"}}
		}
	}
	selected, err := store.Find[document.MediaDeletion](ctx, c, due, options.Find().SetSort(bson.D{{Key: "nextAttemptAt", Value: 1}, {Key: "_id", Value: 1}}).SetLimit(DeletionBatchSize))
	if err != nil || len(selected) == 0 {
		return DeletionResult{}, err
	}
	ids := make([]string, 0, len(selected))
	for _, item := range selected {
		ids = append(ids, item.ID)
	}
	claim := util.UUID()
	fields := bson.M{"claim": claim, "status": "processing", "nextAttemptAt": now.Add(120 * time.Second)}
	if p.SeparateRetryQueue && batchID == "" {
		fields["retryTaskId"] = claim
		if started != "" {
			fields["retryJobStartedAtIso"] = started
		}
	}
	due["_id"] = bson.M{"$in": ids}
	if _, err = c.UpdateMany(ctx, due, bson.M{"$set": fields, "$inc": bson.M{"attempts": 1}}); err != nil {
		return DeletionResult{}, err
	}
	batch, err := store.Find[document.MediaDeletion](ctx, c, bson.M{"_id": due["_id"], "claim": claim})
	if err != nil || len(batch) == 0 {
		return DeletionResult{}, err
	}
	keys := make([]string, 0, len(batch))
	for _, item := range batch {
		keys = append(keys, item.Key)
	}
	failed := map[string]string{}
	results, err := p.Store.DeleteBatch(ctx, util.DistinctIDs(keys))
	if err != nil {
		for _, key := range keys {
			failed[key] = "OutcomeUnknown"
		}
	} else {
		for _, failure := range results {
			failed[failure.Key] = util.FirstNonBlank(failure.Code, "Unknown")
		}
	}
	var success []string
	type failure struct{ status, code string }
	failures := map[failure][]string{}
	for _, item := range batch {
		code, bad := failed[item.Key]
		if !bad {
			success = append(success, item.ID)
			continue
		}
		state := failure{"retry", code}
		if item.Attempts >= MaxDeletionAttempts || permanentDeletionError(code) {
			state.status = "failed"
		}
		failures[state] = append(failures[state], item.ID)
	}
	if len(success) > 0 {
		if _, err = c.DeleteMany(ctx, bson.M{"_id": bson.M{"$in": success}, "claim": claim}); err != nil {
			return DeletionResult{}, err
		}
	}
	if len(failures) > 0 {
		var writes []mongo.WriteModel
		for failure, ids := range failures {
			set := bson.M{"status": failure.status, "lastError": failure.code}
			unset := bson.M{"claim": ""}
			if failure.status == "retry" && !p.SeparateRetryQueue {
				set["nextAttemptAt"] = now.Add(time.Minute)
			} else {
				unset["nextAttemptAt"] = ""
			}
			writes = append(writes, mongo.NewUpdateManyModel().SetFilter(bson.M{"_id": bson.M{"$in": ids}, "claim": claim}).SetUpdate(bson.M{"$set": set, "$unset": unset}))
		}
		if _, err = c.BulkWrite(ctx, writes, options.BulkWrite().SetOrdered(false)); err != nil {
			return DeletionResult{}, err
		}
	}
	return DeletionResult{len(success), len(batch) - len(success)}, nil
}
