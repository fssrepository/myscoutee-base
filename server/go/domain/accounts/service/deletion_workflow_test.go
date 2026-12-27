package service

import (
	"context"
	"errors"
	"slices"
	"strings"
	"testing"
	"time"

	"github.com/fssrepository/myscoutee-base/server/go/common/util"
	"github.com/fssrepository/myscoutee-base/server/go/domain/accounts/document"
	"github.com/fssrepository/myscoutee-base/server/go/domain/email/api"

	jobs "github.com/fssrepository/myscoutee-base/server/go/domain/notifications/service"
	mt "github.com/fssrepository/myscoutee-base/server/go/internal/mongotest"
	"go.mongodb.org/mongo-driver/v2/bson"
)

type warningSender struct {
	out  api.EmailSendResult
	err  error
	sent []api.EmailSendRequest
}

func (w *warningSender) Enabled(context.Context) (bool, error) { return true, nil }
func (w *warningSender) Send(_ context.Context, r api.EmailSendRequest) (api.EmailSendResult, error) {
	w.sent = append(w.sent, r)
	return w.out, w.err
}
func deletionRun(f *mt.Fixture, now time.Time) *jobs.JobRun {
	return &jobs.JobRun{JobRule: jobs.JobRule{Registry: &jobs.NotificationRuleRegistry{DB: f.DB}}, Started: now}
}
func TestDeletionWarningDeliveryStatus(t *testing.T) {
	t.Setenv("EMAIL_ACCOUNT_WARNING_INITIAL_RETRY_DELAY_SECONDS", "60")
	now := time.Now().UTC()
	for _, tc := range []struct {
		name    string
		result  api.EmailSendResult
		err     error
		attempt int
		want    string
		outcome int
	}{
		{"accepted", api.EmailSendResult{Accepted: true, ProviderMessageID: "sent-id"}, nil, 1, "sent", 1},
		{"suppressed", api.Unsubscribed(), nil, 1, "unsubscribed", 0},
		{"retry", api.Retryable("busy", 300), nil, 2, "retry", -1},
		{"final attempt", api.Retryable("busy", 300), nil, 4, "failed", -1},
		{"unknown", api.EmailSendResult{}, errors.New("connection lost"), 1, "unknown", -1},
		{"restored", api.EmailSendResult{}, nil, 1, "cancelled", 0},
		{"expired", api.EmailSendResult{}, nil, 1, "cancelled", 0},
	} {
		t.Run(tc.name, func(t *testing.T) {
			stamp := now.AddDate(0, 0, -27)
			replies := []bson.D{mt.Written(1), mt.Written(1)}
			switch tc.name {
			case "expired":
				stamp = now.AddDate(0, 0, -30)
			case "restored":
				replies = append([]bson.D{loginRows()}, replies...)
			default:
				replies = append([]bson.D{loginRows(bson.M{"email": "user@example.org", "name": "Éva"})}, replies...)
			}
			f := mt.New(t, replies...)
			sender := &warningSender{out: tc.result, err: tc.err}
			claim := bson.M{"_id": "episode", "userId": "user", "deletedAtIso": util.ISO(stamp), "attemptCount": tc.attempt}
			result, err := deliverWarning(t.Context(), f.DB, sender, claim, now, 30, "Subject", "{{name}} {{purgeAt}}")
			if err != nil || result != tc.outcome || len(f.Commands) != len(replies) {
				t.Fatal(result, err)
			}
			if tc.want == "cancelled" {
				if len(sender.sent) > 0 {
					t.Fatal("sent after cancellation")
				}
			} else if len(sender.sent) != 1 || sender.sent[0].TextBody != "Éva "+util.ISO(stamp.AddDate(0, 0, 30)) || sender.sent[0].Metadata["deletionEpisode"] != "episode" {
				t.Fatal(sender.sent)
			}
			update := f.Commands[len(replies)-2].Lookup("updates", "0").Document()
			set := update.Lookup("u", "$set").Document()
			if update.Lookup("q", "attemptCount").AsInt64() != int64(tc.attempt) || update.Lookup("q", "status").StringValue() != "sending" || set.Lookup("status").StringValue() != tc.want {
				t.Fatal(update)
			}
			if tc.want == "retry" {
				at := util.ParseExactInstant(set.Lookup("nextAttemptAtIso").StringValue())
				if at == nil || at.Before(now.Add(299*time.Second)) {
					t.Fatal(set)
				}
			} else if update.Lookup("u", "$unset", "nextAttemptAtIso").Type == 0 {
				t.Fatal(update)
			}
			mark := f.Commands[len(replies)-1].Lookup("updates", "0").Document()
			if mark.Lookup("q", "deletedAtIso").StringValue() != util.ISO(stamp) || mark.Lookup("u", "$set", "deletionWarningFor").StringValue() != util.ISO(stamp) {
				t.Fatal(mark)
			}
		})
	}
}
func TestWarningWorkerClaimsEachEpisodeOnce(t *testing.T) {
	now := time.Now().UTC()
	episode := util.ISO(now.AddDate(0, 0, -26))
	candidate := bson.M{"userId": "new", "deletedAtIso": episode}
	retry := bson.M{"_id": "old", "userId": "old", "deletedAtIso": episode, "attemptCount": 1}
	user := loginRows(bson.M{"email": "user@example.org", "name": "Anna"})
	f := mt.New(t, mt.Written(0), mt.Rows(warningCollection, retry), mt.Value(nil),
		loginRows(candidate, bson.M{"userId": "sent", "deletedAtIso": episode}),
		mt.Rows(warningCollection), mt.Written(1), user, mt.Written(1), mt.Written(1),
		mt.Rows(warningCollection, bson.M{"status": "sent"}), mt.Written(1))
	labels := deletionLabels()
	sender := &warningSender{out: api.EmailSendResult{Accepted: true}}
	run := deletionRun(f, now)
	run.Group = new("team")
	n, err := deliverWarnings(t.Context(), run, PurgeScope{Days: 30, WorkspaceGroups: map[string]string{"a": "team", "b": "another"}}, labels, sender)
	if err != nil || n != 1 || len(sender.sent) != 1 || sender.sent[0].TextBody != "Hello Anna" || sender.sent[0].Subject != "Notice" {
		t.Fatal(n, err, sender.sent)
	}
	if f.Commands[0].Lookup("updates", "0", "u", "$set", "status").StringValue() != "unknown" || f.Commands[2].Lookup("query", "attemptCount").AsInt64() != 1 {
		t.Fatal("unconfirmed mail could be resent")
	}
	filter := f.Commands[3].Lookup("filter").Document()
	if filter.Lookup("workspaceGroupId", "$in", "0").StringValue() != "a" || filter.Lookup("deletedAtIso", "$lte").StringValue() != util.ISO(now.AddDate(0, 0, -25)) || filter.Lookup("deletedAtIso", "$gt").StringValue() != util.ISO(now.AddDate(0, 0, -30)) {
		t.Fatal(filter)
	}
	if n, err = deliverWarnings(t.Context(), run, PurgeScope{Days: 4}, nil, nil); err != nil || n != 0 {
		t.Fatal(n, err)
	}
}
func TestPurgeStagesAreScopedAndUserRemovalIsConditional(t *testing.T) {
	t.Setenv("USERS_ACCOUNT_PURGE_WINDOW_DAYS", "30")
	now := time.Now().UTC()
	episode := util.ISO(now.AddDate(0, 0, -35))
	user := bson.M{"_id": "row", "userId": "u", "profileStatus": "deleted", "deletedAtIso": episode}
	job := document.AccountPurgeJob{ID: "job", UserID: "u", Status: "pending"}
	pending := mt.Value(job)
	job.Status = "running"
	job.LockedUntilISO = util.ISO(now.Add(30 * time.Minute))
	running := mt.Value(job)
	replies := []bson.D{loginRows(user), mt.Rows("accountPurgeJobs"), pending, running, running, running, running}
	for range 8 {
		replies = append(replies, mt.Written(1))
	}
	replies = append(replies, running, mt.Written(1), mt.Value(document.AccountPurgeJob{Status: "completed"}), loginRows(), mt.Rows("accountPurgeJobs"))
	f := mt.New(t, replies...)
	var actions []string
	action := func(key string) PurgeAction {
		return func(_ context.Context, pc *PurgeContext) error {
			if pc.Job.UserID != "u" || pc.Job.Status != "running" {
				t.Fatal("unexpected owner")
			}
			actions = append(actions, key)
			return nil
		}
	}
	p := DeletedAccountPurge{Remote: &PurgeActions{Chat: action("chat"), Delivery: action("delivery"), Help: action("help"), Rules: action("rules")}}
	n, err := p.process(t.Context(), deletionRun(f, now))
	if err != nil || n != 1 || !slices.Equal(actions, []string{"chat", "delivery", "help", "rules"}) || len(f.Commands) != len(replies) {
		t.Fatal(n, err, actions, len(f.Commands))
	}
	var stages, removed []string
	for _, cmd := range f.Commands {
		if stage, ok := cmd.Lookup("update", "$set", "stage").StringValueOK(); ok {
			stages = append(stages, stage)
		}
		if name, ok := cmd.Lookup("delete").StringValueOK(); ok {
			removed = append(removed, name)
		}
	}
	if !slices.Equal(stages, []string{"start", "profile-media", "chat-activity", "referenced-documents", "delete-user", "completed"}) {
		t.Fatal(stages)
	}
	if !slices.Equal(removed, []string{"userFriendships", "integrationTokens", "mcpAuthorizations", "mcpEventSubscriptions", "integrationWebhookDeliveries", "privacyConsents", "accountDeletionWarnings", "userSessionActions", "users"}) {
		t.Fatal(removed)
	}
	filter := f.Commands[16].Lookup("deletes", "0", "q").Document()
	if filter.Lookup("userId").StringValue() != "u" || filter.Lookup("deletedAtIso").StringValue() != episode || filter.Lookup("profileStatus").StringValue() != "deleted" {
		t.Fatal(filter)
	}
	if f.Commands[17].Lookup("update", "$unset", "userId").Type == 0 || f.Commands[17].Lookup("query", "lockedUntilIso").StringValue() != job.LockedUntilISO {
		t.Fatal("unscoped completion")
	}
}
func TestPurgeFailureRetryAndLostOwnership(t *testing.T) {
	for _, tc := range []struct {
		name  string
		retry int32
		delay time.Duration
	}{
		{"first", 0, 15 * time.Minute}, {"second", 1, 30 * time.Minute}, {"capped", 9, 24 * time.Hour},
	} {
		t.Run(tc.name, func(t *testing.T) {
			job := document.AccountPurgeJob{ID: "j", UserID: "u", Status: "running", RetryCount: &tc.retry}
			f := mt.New(t, mt.Value(job), mt.Value(job), mt.Value(job), mt.Value(job))
			pc := &PurgeContext{DB: f.DB, Job: &job, remote: &PurgeActions{Chat: func(context.Context, *PurgeContext) error { return errors.New(strings.Repeat("á", 600)) }}}
			ok, err := (DeletedAccountPurge{}).purgeUser(t.Context(), pc, bson.M{}, time.Now())
			if ok || err != nil || len(f.Commands) != 4 {
				t.Fatal(ok, err)
			}
			set := f.Commands[3].Lookup("update", "$set").Document()
			at := util.ParseExactInstant(set.Lookup("nextRetryAtIso").StringValue())
			start := util.ParseExactInstant(set.Lookup("updatedDate").StringValue())
			if set.Lookup("status").StringValue() != "failed" || set.Lookup("retryCount").AsInt64() != int64(tc.retry+1) || len([]rune(set.Lookup("lastError").StringValue())) != 500 || at.Sub(*start) != tc.delay {
				t.Fatal(set)
			}
		})
	}
	f := mt.New(t, mt.Value(nil))
	pc := &PurgeContext{DB: f.DB, Job: &document.AccountPurgeJob{ID: "j", UserID: "u", Status: "pending"}}
	if ok, err := (DeletedAccountPurge{}).purgeUser(t.Context(), pc, nil, time.Now()); ok || err != nil || len(f.Commands) != 1 {
		t.Fatal("lost lease", ok, err)
	}
}
func TestPendingPurgeRechecksCurrentProfile(t *testing.T) {
	t.Setenv("USERS_ACCOUNT_PURGE_WINDOW_DAYS", "30")
	now := time.Now().UTC()
	jobs := mt.Rows("accountPurgeJobs", bson.M{"userId": "other", "baseGroupId": "group"}, bson.M{"userId": "restored"}, bson.M{"userId": "gone"})
	f := mt.New(t, loginRows(), loginRows(), jobs, loginRows(bson.M{"profileStatus": "public"}), loginRows(), mt.Value(document.AccountPurgeJob{Status: "completed"}))
	n, err := (DeletedAccountPurge{}).process(t.Context(), deletionRun(f, now))
	if err != nil || n != 0 || len(f.Commands) != 6 || f.Commands[3].Lookup("filter", "userId").StringValue() != "restored" || f.Commands[5].Lookup("query", "userId").StringValue() != "gone" {
		t.Fatal(n, err, len(f.Commands))
	}
}
