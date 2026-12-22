package service

import (
	"context"
	"errors"
	"log"
	"os"
	"strconv"
	"time"

	"go.mongodb.org/mongo-driver/v2/bson"
	"go.mongodb.org/mongo-driver/v2/mongo"
	"go.mongodb.org/mongo-driver/v2/mongo/options"

	store "github.com/fssrepository/myscoutee-base/server/go/common/mongo"
	"github.com/fssrepository/myscoutee-base/server/go/common/util"
	"github.com/fssrepository/myscoutee-base/server/go/domain/email/api"
	mail "github.com/fssrepository/myscoutee-base/server/go/domain/email/service"
	i18n "github.com/fssrepository/myscoutee-base/server/go/domain/localization/service"
	jobs "github.com/fssrepository/myscoutee-base/server/go/domain/notifications/service"
	platform "github.com/fssrepository/myscoutee-base/server/go/domain/platform/service"
)

const warningRule = "account-deletion-warning"
const warningCollection = "accountDeletionWarnings"
const warningDays = 5
const warningAttempts = 4

type DeletedAccountWarning struct {
	Purge  DeletedAccountPurge
	Labels map[*mongo.Database]*i18n.Cache
}

func (w DeletedAccountWarning) Start(ctx context.Context, registries []*jobs.NotificationRuleRegistry) {
	delay, err := strconv.Atoi(os.Getenv("EMAIL_ACCOUNT_WARNING_CHECK_DELAY_MS"))
	if err != nil || delay <= 0 {
		delay = 60000
	}
	go func() {
		for ctx.Err() == nil {
			for _, registry := range registries {
				groups, err := registry.ConfiguredGroups(ctx, warningRule)
				if err != nil {
					log.Print("account warning schedule unavailable")
					continue
				}
				for _, job := range groups {
					if w.tick(ctx, job, time.Now()) != nil && ctx.Err() == nil {
						log.Print("account deletion warning failed")
					}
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

func dueWarnings(group *string, now time.Time) bson.M {
	return bson.M{"baseGroupId": group, "status": "retry", "nextAttemptAtIso": bson.M{"$lte": util.ISO(now)}, "attemptCount": bson.M{"$lt": warningAttempts}}
}

func (w DeletedAccountWarning) tick(ctx context.Context, job jobs.JobRule, now time.Time) error {
	db := job.Registry.DB
	labels := w.Labels[db]
	delivery := mail.Delivery{DB: db, Demo: job.Registry.Demo, Labels: labels, Subscriptions: mail.Subscriptions{Secrets: platform.DeploymentSecrets{}}}
	due, err := job.Due(ctx, now)
	if err != nil {
		return err
	}
	mode := jobs.ScheduledJob
	if !due {
		if enabled, err := delivery.Enabled(ctx); err != nil || !enabled {
			return err
		}
		err = db.Collection(warningCollection).FindOne(ctx, dueWarnings(job.Group, now)).Err()
		if errors.Is(err, mongo.ErrNoDocuments) {
			return nil
		}
		if err != nil {
			return err
		}
		mode = jobs.QueuedJob
	}
	run, err := job.Begin(ctx, mode, "account.deletion.warning.started", warningRule, now)
	if err != nil || run == nil {
		return err
	}
	count := 0
	status, detail := "completed", "operator.email.notConfigured"
	enabled, err := delivery.Enabled(ctx)
	if err == nil && enabled {
		detail = "account.deletion.warning.completed"
		var scope PurgeScope
		scope, err = w.Purge.scope(ctx, db, job.Group)
		if err == nil {
			count, err = deliverWarnings(ctx, run, scope, labels, delivery)
		}
	}
	if err != nil {
		status, detail = "failed", "account.deletion.warning.failed"
	}
	_, finishErr := run.Finish(ctx, count, status, detail)
	return errors.Join(err, finishErr)
}

// The deletion timestamp identifies an episode. Only an explicit retry can acquire a second claim.
func deliverWarnings(ctx context.Context, run *jobs.JobRun, scope PurgeScope, labels *i18n.Cache, delivery api.Sending) (int, error) {
	days := min(365, max(1, scope.Days))
	if days < warningDays {
		return 0, nil
	}
	db, group, now := run.Registry.DB, run.Group, run.Started
	warnings := db.Collection(warningCollection)
	_, err := warnings.UpdateMany(ctx, bson.M{"baseGroupId": group, "status": "sending", "startedAtIso": bson.M{"$lt": util.ISO(now.Add(-120 * time.Second))}}, bson.M{"$set": bson.M{"status": "unknown", "error": "Delivery outcome is unknown; automatic resend suppressed."}})
	if err != nil {
		return 0, err
	}
	selected, err := labels.Resolve(ctx, "en")
	if err != nil {
		return 0, err
	}
	bundle := selected.Bundle("en", "en", "").Data
	subject, hasSubject := bundle["account.deletion.warning.subject"]
	body, hasBody := bundle["account.deletion.warning.body"]
	if !hasSubject || !hasBody {
		return 0, errors.New("account deletion email translations are missing")
	}
	sent, failed := 0, 0
	deliver := func(claim bson.M) error {
		outcome, err := deliverWarning(ctx, db, delivery, claim, now, days, subject, body)
		if outcome > 0 {
			sent++
		} else if outcome < 0 {
			failed++
		}
		return err
	}
	queued, err := store.Find[bson.M](ctx, warnings, dueWarnings(group, now), options.Find().SetSort(bson.D{{Key: "nextAttemptAtIso", Value: 1}, {Key: "_id", Value: 1}}).SetLimit(100))
	if err != nil {
		return 0, err
	}
	for _, retry := range queued {
		filter := dueWarnings(group, now)
		filter["_id"], filter["attemptCount"] = retry["_id"], retry["attemptCount"]
		update := bson.M{"$set": bson.M{"status": "sending", "startedAtIso": util.ISO(now)}, "$inc": bson.M{"attemptCount": 1}, "$unset": bson.M{"nextAttemptAtIso": ""}}
		claim, err := store.One[bson.M](warnings.FindOneAndUpdate(ctx, filter, update, options.FindOneAndUpdate().SetReturnDocument(options.After)))
		if err != nil {
			return sent, err
		}
		if claim != nil {
			if err = deliver(*claim); err != nil {
				return sent, err
			}
		}
	}
	candidates := bson.M{"profileStatus": "deleted", "workspaceGroupId": scope.WorkspaceCriteria(group),
		"deletedAtIso": bson.M{"$gt": util.ISO(now.UTC().AddDate(0, 0, -days)), "$lte": util.ISO(now.UTC().AddDate(0, 0, warningDays-days))},
		"$expr":        bson.M{"$ne": bson.A{"$deletedAtIso", bson.M{"$ifNull": bson.A{"$deletionWarningFor", ""}}}}}
	users, err := store.Find[bson.M](ctx, db.Collection("users"), candidates, options.Find().SetSort(bson.D{{Key: "deletedAtIso", Value: 1}, {Key: "userId", Value: 1}}).SetLimit(100).SetProjection(bson.M{"userId": 1, "deletedAtIso": 1}))
	if err != nil {
		return sent, err
	}
	for _, u := range users {
		uid, episode := field(u, "userId"), field(u, "deletedAtIso")
		id := uid + ":" + episode
		existing, err := store.One[bson.M](warnings.FindOne(ctx, bson.M{"_id": id}))
		if err != nil {
			return sent, err
		}
		if existing != nil {
			if (*existing)["status"] != "sending" {
				if err = markWarning(ctx, db, uid, episode); err != nil {
					return sent, err
				}
			}
			continue
		}
		claim := bson.M{"_id": id, "baseGroupId": group, "userId": uid, "deletedAtIso": episode, "status": "sending", "startedAtIso": util.ISO(now), "attemptCount": 1}
		if _, err = warnings.InsertOne(ctx, claim); mongo.IsDuplicateKeyError(err) {
			continue
		} else if err != nil {
			return sent, err
		}
		if err = deliver(claim); err != nil {
			return sent, err
		}
	}
	if failed > 0 {
		return sent, errors.New("some deletion warnings were not accepted")
	}
	return sent, nil
}

func deliverWarning(ctx context.Context, db *mongo.Database, delivery api.Sending, claim bson.M, now time.Time, days int, subject, body string) (int, error) {
	id, uid, episode := field(claim, "_id"), field(claim, "userId"), field(claim, "deletedAtIso")
	stamp := util.ParseExactInstant(episode)
	if stamp == nil {
		return 0, errors.New("invalid deletion timestamp")
	}
	purgeAt := stamp.Add(time.Duration(days) * 24 * time.Hour)
	attempts := Count(claim["attemptCount"])
	status, outcome := "cancelled", 0
	var providerID any
	var next string
	if purgeAt.After(now) {
		user, err := store.One[bson.M](db.Collection("users").FindOne(ctx, bson.M{"userId": uid, "profileStatus": "deleted", "deletedAtIso": episode}))
		if err != nil {
			return 0, err
		}
		if user != nil {
			name := field(*user, "name")
			result, err := delivery.Send(ctx, api.EmailSendRequest{ToEmail: field(*user, "email"), ToName: name, Subject: subject, TextBody: mail.RenderText(body, map[string]string{"name": name, "purgeAt": util.ISO(purgeAt)}), Category: warningRule, Metadata: map[string]string{"deletionEpisode": id}})
			if err != nil {
				result = api.Unknown("Email delivery outcome is unknown.")
			}
			if result.ProviderMessageID != "" || result.Accepted {
				providerID = result.ProviderMessageID
			}
			switch {
			case result.Suppressed:
				status = "unsubscribed"
			case result.Accepted:
				status, outcome = "sent", 1
			case result.OutcomeUnknown:
				status, outcome = "unknown", -1
			default:
				status, outcome = "failed", -1
				if result.Retryable && attempts >= 1 && attempts < warningAttempts {
					finished := time.Now()
					remaining := max(int64(0), int64(purgeAt.Sub(finished)/time.Second))
					base, err := strconv.ParseInt(os.Getenv("EMAIL_ACCOUNT_WARNING_INITIAL_RETRY_DELAY_SECONDS"), 10, 64)
					if err != nil {
						base = 60
					}
					delay := max(min(remaining, max(1, base))<<(attempts-1), result.RetryAfterSeconds)
					next = util.ISO(finished.Add(time.Duration(min(remaining, delay)) * time.Second))
					status = "retry"
				}
			}
		}
	}
	fields := bson.M{"status": status, "providerMessageId": providerID, "finishedAtIso": util.ISO(time.Now())}
	update := bson.M{"$set": fields}
	if next != "" {
		fields["nextAttemptAtIso"] = next
	} else {
		update["$unset"] = bson.M{"nextAttemptAtIso": ""}
	}
	_, err := db.Collection(warningCollection).UpdateOne(ctx, bson.M{"_id": id, "status": "sending", "attemptCount": attempts}, update)
	if err != nil {
		return 0, err
	}
	return outcome, markWarning(ctx, db, uid, episode)
}

func markWarning(ctx context.Context, db *mongo.Database, user, episode string) error {
	_, err := db.Collection("users").UpdateOne(ctx, bson.M{"userId": user, "deletedAtIso": episode}, bson.M{"$set": bson.M{"deletionWarningFor": episode}})
	return err
}
