package service

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"log"
	"os"
	"strconv"
	"strings"
	"time"

	"go.mongodb.org/mongo-driver/v2/bson"
	"go.mongodb.org/mongo-driver/v2/mongo"
	"go.mongodb.org/mongo-driver/v2/mongo/options"

	store "github.com/fssrepository/myscoutee-base/server/go/common/mongo"
	"github.com/fssrepository/myscoutee-base/server/go/common/util"
	"github.com/fssrepository/myscoutee-base/server/go/domain/accounts/document"
	"github.com/fssrepository/myscoutee-base/server/go/domain/accounts/repository"
	help "github.com/fssrepository/myscoutee-base/server/go/domain/help/service"
	integrations "github.com/fssrepository/myscoutee-base/server/go/domain/integrations/service"
	media "github.com/fssrepository/myscoutee-base/server/go/domain/media/service"
	jobs "github.com/fssrepository/myscoutee-base/server/go/domain/notifications/service"
)

const accountPurgeRule = "account-purge"

type PurgeScope struct {
	Days            int
	WorkspaceGroups map[string]string
}

type ProductPurge interface {
	integrations.ParticipantRecords
	Scope(context.Context, *mongo.Database, *string) (PurgeScope, error)
	BeforeChat(context.Context, *PurgeContext) error
	References(context.Context, *PurgeContext) error
	Unlink(context.Context, *PurgeContext) error
}

type PurgeAction func(context.Context, *PurgeContext) error
type PurgeActions struct{ Chat, Delivery, Help, Rules PurgeAction }
type DeletedAccountPurge struct {
	Remote  *PurgeActions
	Store   media.ObjectStore
	Product ProductPurge
	Chat    func(context.Context, *mongo.Database, media.Storage, string) error
}

type PurgeContext struct {
	remote  *PurgeActions
	DB      *mongo.Database
	Storage media.Storage
	Job     *document.AccountPurgeJob
	Group   *string
}

func (p DeletedAccountPurge) Start(ctx context.Context, registries []*jobs.NotificationRuleRegistry) {
	delay, err := strconv.Atoi(os.Getenv("USERS_DELETED_ACCOUNT_PURGE_DELAY_MS"))
	if err != nil || delay <= 0 {
		delay = 3600000
	}
	go func() {
		for ctx.Err() == nil {
			for _, registry := range registries {
				if err := p.tick(ctx, registry); err != nil && ctx.Err() == nil {
					log.Print("account purge tick failed: ", err)
				}
			}
			select {
			case <-ctx.Done():
				return
			case <-time.After(time.Duration(delay) * time.Millisecond):
			}
		}
	}()
}

func (p DeletedAccountPurge) tick(ctx context.Context, registry *jobs.NotificationRuleRegistry) error {
	groups, err := registry.ConfiguredGroups(ctx, accountPurgeRule)
	if err != nil {
		return err
	}
	var problems error
	for _, job := range groups {
		run, err := job.Begin(ctx, jobs.ScheduledJob, "Scheduled deleted-account purge started.", accountPurgeRule, time.Now())
		if err != nil {
			problems = errors.Join(problems, err)
			continue
		}
		if run == nil {
			continue
		}
		count, err := p.process(ctx, run)
		status, detail := "completed", "Processed scheduled deleted-account purge work."
		if err != nil {
			count, status, detail = 0, "failed", strings.TrimSpace(err.Error())
		}
		_, finishErr := run.Finish(ctx, count, status, detail)
		problems = errors.Join(problems, err, finishErr)
	}
	return problems
}

func (p DeletedAccountPurge) scope(ctx context.Context, db *mongo.Database, group *string) (PurgeScope, error) {
	if p.Product != nil {
		return p.Product.Scope(ctx, db, group)
	}
	days, err := strconv.Atoi(os.Getenv("USERS_ACCOUNT_PURGE_WINDOW_DAYS"))
	if err != nil {
		days = 30
	}
	return PurgeScope{Days: days}, nil
}

func (p DeletedAccountPurge) process(ctx context.Context, run *jobs.JobRun) (int, error) {
	db, group, now := run.Registry.DB, run.Group, run.Started
	scope, err := p.scope(ctx, db, group)
	if err != nil {
		return 0, err
	}
	cutoff := util.ISO(now.Add(-time.Duration(min(365, max(1, scope.Days))) * 24 * time.Hour))
	matches := func(user bson.M) bool {
		id, found := scope.WorkspaceGroups[field(user, "workspaceGroupId")]
		if group == nil {
			return !found
		}
		return found && *group == id
	}
	storage := media.Storage{Store: p.Store, Demo: run.Registry.Demo}
	count := 0
	users := db.Collection("users")
	for _, status := range []string{"deleted", "onboarding"} {
		expired, err := store.Find[bson.M](ctx, users, bson.M{"profileStatus": status, "deletedAtIso": bson.M{"$lte": cutoff, "$ne": ""}})
		if err != nil {
			return 0, err
		}
		for _, user := range expired {
			id := field(user, "userId")
			if id == "" || !matches(user) {
				continue
			}
			job, err := loadPurgeJob(ctx, db, id, group, now)
			if err != nil {
				return 0, err
			}
			if job == nil {
				continue
			}
			cleaned, err := p.purgeUser(ctx, &PurgeContext{p.Remote, db, storage, job, group}, user, now)
			if err != nil {
				return 0, err
			}
			if cleaned {
				count++
			}
		}
	}
	pending, err := repository.PurgesByStatus(ctx, db, []string{"pending", "running", "failed"})
	if err != nil {
		return 0, err
	}
	for i := range pending {
		job := &pending[i]
		if job.UserID == "" || !purgeDue(job, now) || (group == nil && job.BaseGroupID != "") || (group != nil && *group != job.BaseGroupID) {
			continue
		}
		user, err := store.One[bson.M](users.FindOne(ctx, bson.M{"userId": job.UserID}))
		if err != nil {
			return 0, err
		}
		pc := &PurgeContext{p.Remote, db, storage, job, group}
		if user == nil {
			if err := pc.complete(ctx, now); err != nil {
				return 0, err
			}
			continue
		}
		status, deleted := field(*user, "profileStatus"), field(*user, "deletedAtIso")
		if status != "deleted" && status != "onboarding" || deleted == "" || deleted > cutoff || !matches(*user) {
			continue
		}
		cleaned, err := p.purgeUser(ctx, pc, *user, now)
		if err != nil {
			return 0, err
		}
		if cleaned {
			count++
		}
	}
	return count, nil
}

func loadPurgeJob(ctx context.Context, db *mongo.Database, id string, group *string, now time.Time) (*document.AccountPurgeJob, error) {
	if job, err := repository.PurgeForUser(ctx, db, id); job != nil || err != nil {
		return job, err
	}
	hash := sha256.Sum256([]byte("account-purge:" + id))
	queued := bson.M{"userId": id, "baseGroupId": group, "userHash": hex.EncodeToString(hash[:]), "status": "pending", "stage": "queued", "retryCount": 0, "createdDate": util.ISO(now), "updatedDate": util.ISO(now)}
	return store.One[document.AccountPurgeJob](db.Collection(document.AccountPurgeJobCollection).FindOneAndUpdate(ctx, bson.M{"userId": id}, bson.M{"$setOnInsert": queued}, options.FindOneAndUpdate().SetUpsert(true).SetReturnDocument(options.After)))
}

func purgeDue(job *document.AccountPurgeJob, now time.Time) bool {
	var deadline string
	switch job.Status {
	case "completed":
		return false
	case "running":
		deadline = job.LockedUntilISO
	case "failed":
		deadline = job.NextRetryAtISO
	}
	at := util.ParseExactInstant(deadline)
	return at == nil || !at.After(now)
}

var lostPurge = errors.New("account purge ownership changed")

func (p *PurgeContext) update(ctx context.Context, fields bson.M, remove ...string) error {
	filter := bson.M{"_id": p.Job.ID, "userId": p.Job.UserID, "status": p.Job.Status}
	if p.Job.LockedUntilISO != "" {
		filter["lockedUntilIso"] = p.Job.LockedUntilISO
	} else {
		filter["lockedUntilIso"] = bson.M{"$in": bson.A{nil, ""}}
	}
	update := bson.M{"$set": fields}
	if len(remove) > 0 {
		unset := bson.M{}
		for _, name := range remove {
			unset[name] = ""
		}
		update["$unset"] = unset
	}
	saved, err := store.One[document.AccountPurgeJob](p.DB.Collection(document.AccountPurgeJobCollection).FindOneAndUpdate(ctx, filter, update, options.FindOneAndUpdate().SetReturnDocument(options.After)))
	if err != nil {
		return err
	}
	if saved == nil {
		return lostPurge
	}
	*p.Job = *saved
	return nil
}

func (p *PurgeContext) Mark(ctx context.Context, stage string) error {
	now := time.Now()
	return p.update(ctx, bson.M{"status": "running", "stage": stage, "updatedDate": util.ISO(now), "lockedUntilIso": util.ISO(now.Add(30 * time.Minute))})
}

func (p *PurgeContext) RememberOwned(ctx context.Context, events, assets []string) error {
	eventIDs := util.DistinctIDs(append(p.Job.OwnedEventIDs, events...))
	assetIDs := util.DistinctIDs(append(p.Job.OwnedAssetIDs, assets...))
	return p.update(ctx, bson.M{"ownedEventIds": eventIDs, "ownedAssetIds": assetIDs})
}

func (p *PurgeContext) complete(ctx context.Context, now time.Time) error {
	stamp := util.ISO(now)
	return p.update(ctx, bson.M{"status": "completed", "stage": "completed", "ownedEventIds": bson.A{}, "ownedAssetIds": bson.A{}, "completedAtIso": stamp, "updatedDate": stamp}, "userId", "nextRetryAtIso", "lockedUntilIso", "lastError")
}

func (p *PurgeContext) fail(ctx context.Context, cause error) error {
	now := time.Now()
	retry := int32(1)
	if p.Job.RetryCount != nil {
		retry += max(0, *p.Job.RetryCount)
	}
	delay := min(24*time.Hour, 15*time.Minute<<min(7, retry-1))
	detail := []rune(strings.TrimSpace(cause.Error()))
	return p.update(ctx, bson.M{"status": "failed", "retryCount": retry, "nextRetryAtIso": util.ISO(now.Add(delay)), "lastError": string(detail[:min(len(detail), 500)]), "updatedDate": util.ISO(now)}, "lockedUntilIso")
}

func (p DeletedAccountPurge) purgeUser(ctx context.Context, pc *PurgeContext, user bson.M, now time.Time) (bool, error) {
	job := pc.Job
	if !purgeDue(job, now) {
		return false, nil
	}
	err := pc.update(ctx, bson.M{"baseGroupId": pc.Group, "status": "running", "stage": "start", "startedAtIso": util.FirstNonBlank(job.StartedAtISO, util.ISO(now)), "lockedUntilIso": util.ISO(now.Add(30 * time.Minute)), "updatedDate": util.ISO(now)}, "nextRetryAtIso", "lastError")
	if errors.Is(err, lostPurge) {
		return false, nil
	}
	if err != nil {
		return false, err
	}
	if err = p.cleanup(ctx, pc, user); err != nil {
		if errors.Is(err, lostPurge) {
			return false, nil
		}
		return false, pc.fail(ctx, err)
	}
	return true, pc.complete(ctx, time.Now())
}

func (pc *PurgeContext) PurgeNotificationDelivery(ctx context.Context) error {
	if pc.remote != nil {
		return pc.remote.Delivery(ctx, pc)
	}
	return jobs.PurgeDeliveryData(ctx, pc.DB, pc.Job.UserID)
}
func (pc *PurgeContext) AnonymizeNotificationAuthors(ctx context.Context) error {
	if pc.remote != nil {
		return pc.remote.Rules(ctx, pc)
	}
	return jobs.AnonymizeRuleAuthors(ctx, pc.DB, pc.Job.UserID)
}
func (pc *PurgeContext) AnonymizeHelpAuthors(ctx context.Context) error {
	if pc.remote != nil {
		return pc.remote.Help(ctx, pc)
	}
	return help.AnonymizeAuthors(ctx, pc.DB, pc.Job.UserID)
}
func (p DeletedAccountPurge) cleanup(ctx context.Context, pc *PurgeContext, user bson.M) error {
	job := pc.Job
	if p.Product == nil && (len(job.OwnedEventIDs) > 0 || len(job.OwnedAssetIDs) > 0) {
		return errors.New("recorded product cleanup requires its installed owner")
	}
	if err := pc.Mark(ctx, "profile-media"); err != nil {
		return err
	}
	for _, ref := range ProfileStrings(user["images"]) {
		if err := pc.Storage.Delete(ctx, ref); err != nil {
			return err
		}
	}
	if p.Product != nil {
		if err := p.Product.BeforeChat(ctx, pc); err != nil {
			return err
		}
	}
	if err := pc.Mark(ctx, "chat-activity"); err != nil {
		return err
	}
	if pc.remote != nil {
		if err := pc.remote.Chat(ctx, pc); err != nil {
			return err
		}
	} else if err := p.Chat(ctx, pc.DB, pc.Storage, job.UserID); err != nil {
		return err
	}
	if err := pc.Mark(ctx, "referenced-documents"); err != nil {
		return err
	}
	if p.Product == nil {
		if err := store.DeleteByAnyField(ctx, pc.DB, "userFriendships", job.UserID, "leftUserId", "rightUserId"); err != nil {
			return err
		}
		if err := pc.PurgeAccess(ctx, nil); err != nil {
			return err
		}
		if err := pc.DeleteSessionActions(ctx); err != nil {
			return err
		}
		if err := pc.PurgeNotificationDelivery(ctx); err != nil {
			return err
		}
		if err := pc.AnonymizeHelpAuthors(ctx); err != nil {
			return err
		}
		if err := pc.AnonymizeNotificationAuthors(ctx); err != nil {
			return err
		}
	} else {
		if err := p.Product.References(ctx, pc); err != nil {
			return err
		}
		if err := pc.Mark(ctx, "global-identity-unlink"); err != nil {
			return err
		}
		if err := p.Product.Unlink(ctx, pc); err != nil {
			return err
		}
	}
	if err := pc.Mark(ctx, "delete-user"); err != nil {
		return err
	}
	filter := bson.M{"_id": user["_id"], "userId": job.UserID, "profileStatus": user["profileStatus"], "deletedAtIso": user["deletedAtIso"]}
	result, err := pc.DB.Collection("users").DeleteOne(ctx, filter)
	if err != nil {
		return err
	}
	if result.DeletedCount == 0 {
		return errors.New("account deletion request changed")
	}
	if user["accountPurgePendingCounterTracked"] == true {
		return jobs.AdjustPendingCount(ctx, pc.DB, pc.Group, accountPurgeRule, -1, "admin.jobs.table.affected")
	}
	return nil
}

func (p *PurgeContext) PurgeAccess(ctx context.Context, product integrations.ParticipantRecords) error {
	if err := integrations.PurgeParticipantData(ctx, p.DB, p.Job.UserID, product); err != nil {
		return err
	}
	for _, name := range []string{"privacyConsents", "accountDeletionWarnings"} {
		if err := store.DeleteByAnyField(ctx, p.DB, name, p.Job.UserID, "userId"); err != nil {
			return err
		}
	}
	return nil
}

func (p *PurgeContext) DeleteSessionActions(ctx context.Context) error {
	return store.DeleteByAnyField(ctx, p.DB, "userSessionActions", p.Job.UserID, "userId", "createdUser", "updatedUser")
}
