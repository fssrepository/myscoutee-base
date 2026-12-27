package service

import (
	"context"
	"errors"
	"testing"
	"testing/synctest"
	"time"

	"github.com/fssrepository/myscoutee-base/server/go/common/redis"
	"github.com/fssrepository/myscoutee-base/server/go/common/util"
	"github.com/fssrepository/myscoutee-base/server/go/domain/email/api"
	i18n "github.com/fssrepository/myscoutee-base/server/go/domain/localization/service"
	jobs "github.com/fssrepository/myscoutee-base/server/go/domain/notifications/service"
	mt "github.com/fssrepository/myscoutee-base/server/go/internal/mongotest"
	"go.mongodb.org/mongo-driver/v2/bson"
	"go.mongodb.org/mongo-driver/v2/mongo"
)

func deletionRegistry(t *testing.T, f *mt.Fixture) *jobs.NotificationRuleRegistry {
	t.Helper()
	// Keep scheduler telemetry offline, as in the notification worker tests.
	client := redis.New("127.0.0.1:0")
	if err := client.Close(); err != nil {
		t.Fatal(err)
	}
	return &jobs.NotificationRuleRegistry{DB: f.DB, Redis: client}
}
func deletionSchedule(key string) bson.M {
	return bson.M{"ruleKey": key, "enabled": true, "triggerKind": "timed", "timing": bson.M{
		"mode": "interval", "time": "00:00", "timezone": "UTC", "intervalAmount": 1, "intervalUnit": "minutes",
	}}
}

func TestPurgeScheduleClaimsBeforeScanningAndRecordsFailure(t *testing.T) {
	rule := deletionSchedule(accountPurgeRule)
	snapshot := mt.Rows("notificationRuleConfigs", rule)
	claimed := mt.Value(rule)
	for _, tc := range []struct {
		name    string
		replies []bson.D
		wantErr bool
		status  string
	}{
		{"unavailable", []bson.D{mt.Failure()}, true, ""},
		{"not configured", []bson.D{mt.Rows("notificationRuleConfigs")}, false, ""},
		{"disabled", []bson.D{mt.Rows("notificationRuleConfigs", bson.M{"ruleKey": accountPurgeRule, "enabled": false})}, false, ""},
		{"lost claim", []bson.D{snapshot, snapshot, mt.Value(nil)}, false, ""},
		{"failed claim", []bson.D{snapshot, snapshot, mt.Failure()}, true, ""},
		{"failed scan", []bson.D{snapshot, snapshot, claimed, mt.Failure(), claimed}, true, "failed"},
		{"empty queue", []bson.D{snapshot, snapshot, claimed, loginRows(), loginRows(), mt.Rows("accountPurgeJobs"), claimed}, false, "completed"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			f := mt.New(t, tc.replies...)
			err := (DeletedAccountPurge{}).tick(t.Context(), deletionRegistry(t, f))
			if (err != nil) != tc.wantErr || len(f.Commands) != len(tc.replies) {
				t.Fatalf("commands %d, error %v", len(f.Commands), err)
			}
			if tc.status != "" {
				fields := f.Commands[len(f.Commands)-1].Lookup("update", "$set").Document()
				if fields.Lookup("runState.lastRunStatus").StringValue() != tc.status || fields.Lookup("runState.lastRunCount").AsInt64() != 0 {
					t.Errorf("completion: %s", fields)
				}
			}
		})
	}
}

func TestDeletionWarningScheduleChecksProviderBeforeClaimingRetries(t *testing.T) {
	rule := deletionSchedule(warningRule)
	due := mt.Rows("notificationRuleConfigs", rule)
	idle := mt.Rows("notificationRuleConfigs")
	claimed := mt.Value(rule)
	enabled := mt.Rows("operatorEmailConfigurations", bson.M{"enabled": true, "credential": bson.M{}})
	disabled := mt.Rows("operatorEmailConfigurations")
	for _, tc := range []struct {
		name    string
		replies []bson.D
		wantErr bool
		detail  string
	}{
		{"unavailable", []bson.D{mt.Failure()}, true, ""},
		{"disabled provider", []bson.D{idle, disabled}, false, ""},
		{"settings unavailable", []bson.D{idle, mt.Failure()}, true, ""},
		{"nothing queued", []bson.D{idle, enabled, mt.Rows(warningCollection)}, false, ""},
		{"queue unavailable", []bson.D{idle, enabled, mt.Failure()}, true, ""},
		{"queued but already claimed", []bson.D{idle, enabled, mt.Rows(warningCollection, bson.M{"_id": "retry"}), due, mt.Value(nil)}, false, ""},
		{"failed claim", []bson.D{due, due, mt.Failure()}, true, ""},

		{"configuration read failed", []bson.D{due, due, claimed, mt.Failure(), claimed}, true, "account.deletion.warning.failed"},
		{"retention shorter than warning", []bson.D{due, due, claimed, enabled, claimed}, false, "account.deletion.warning.completed"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			t.Setenv("USERS_ACCOUNT_PURGE_WINDOW_DAYS", "4")
			f := mt.New(t, tc.replies...)
			job := jobs.JobRule{Registry: deletionRegistry(t, f), Key: warningRule}
			err := (DeletedAccountWarning{}).tick(t.Context(), job, time.Now())
			if (err != nil) != tc.wantErr || len(f.Commands) != len(tc.replies) {
				t.Fatalf("commands %d, error %v", len(f.Commands), err)
			}
			if tc.detail != "" {
				fields := f.Commands[len(f.Commands)-1].Lookup("update", "$set").Document()
				if fields.Lookup("runState.lastRunDetail").StringValue() != tc.detail {
					t.Errorf("detail: %s", fields)
				}
			}
		})
	}
}

func deletionLabels() *i18n.Cache {
	return i18n.Consumer(func(context.Context, string, string, string) (i18n.Bundle, error) {
		return i18n.Bundle{Lang: "en", Version: "v1", Data: map[string]string{
			"account.deletion.warning.subject": "Notice", "account.deletion.warning.body": "Hello {{name}}",
		}}, nil
	})
}

func TestDeletionWarningsRejectMissingTranslationsBeforeSending(t *testing.T) {
	for _, key := range []string{"subject", "body", "load"} {
		t.Run(key, func(t *testing.T) {
			labels := i18n.Consumer(func(context.Context, string, string, string) (i18n.Bundle, error) {
				if key == "load" {
					return i18n.Bundle{}, errors.New("translations offline")
				}
				return i18n.Bundle{Lang: "en", Version: "v1", Data: map[string]string{"account.deletion.warning." + key: "only one string"}}, nil
			})
			f := mt.New(t, mt.Written(0))
			sender := new(warningSender)
			n, err := deliverWarnings(t.Context(), deletionRun(f, time.Now()), PurgeScope{Days: 30}, labels, sender)
			if err == nil || n != 0 || len(f.Commands) != 1 || len(sender.sent) != 0 {
				t.Fatalf("count %d, commands %d, error %v", n, len(f.Commands), err)
			}
		})
	}
}

func TestDeletionWarningsRetryClaimsAndConcurrentInsert(t *testing.T) {
	now := time.Now().UTC()
	episode := util.ISO(now.AddDate(0, 0, -26))
	candidate := bson.M{"userId": "u", "deletedAtIso": episode}
	retry := bson.M{"_id": "u:" + episode, "userId": "u", "deletedAtIso": episode, "attemptCount": 1}
	claimed := mt.Value(bson.M{"_id": "u:" + episode, "userId": "u", "deletedAtIso": episode, "attemptCount": 2})
	user := loginRows(bson.M{"email": "user@example.org", "name": "Anna"})
	due := mt.Rows(warningCollection, retry)
	empty := mt.Rows(warningCollection)
	duplicate := bson.D{{Key: "ok", Value: 0}, {Key: "code", Value: 11000}, {Key: "errmsg", Value: "duplicate key"}}
	for _, tc := range []struct {
		name         string
		replies      []bson.D
		accepted     bool
		calls, count int
		wantErr      bool
	}{
		{"expire stale claims", []bson.D{mt.Failure()}, false, 0, 0, true},
		{"read queue", []bson.D{mt.Written(0), mt.Failure()}, false, 0, 0, true},
		{"claim retry", []bson.D{mt.Written(0), due, mt.Failure()}, false, 0, 0, true},
		{"recheck account", []bson.D{mt.Written(0), due, claimed, mt.Failure()}, false, 0, 0, true},
		{"restored", []bson.D{mt.Written(0), due, claimed, loginRows(), mt.Written(1), mt.Written(0), loginRows()}, true, 0, 0, false},
		{"retry delivered", []bson.D{mt.Written(0), due, claimed, user, mt.Written(1), mt.Written(1), loginRows()}, true, 1, 1, false},
		{"retry failed", []bson.D{mt.Written(0), due, claimed, user, mt.Written(1), mt.Written(1), loginRows()}, false, 1, 0, true},
		{"read candidates", []bson.D{mt.Written(0), empty, mt.Failure()}, false, 0, 0, true},
		{"read episode", []bson.D{mt.Written(0), empty, loginRows(candidate), mt.Failure()}, false, 0, 0, true},
		{"another sender", []bson.D{mt.Written(0), empty, loginRows(candidate), mt.Rows(warningCollection, bson.M{"status": "sending"})}, false, 0, 0, false},
		{"mark sent episode", []bson.D{mt.Written(0), empty, loginRows(candidate), mt.Rows(warningCollection, bson.M{"status": "sent"}), mt.Failure()}, false, 0, 0, true},
		{"concurrent insert", []bson.D{mt.Written(0), empty, loginRows(candidate), empty, duplicate}, false, 0, 0, false},
		{"claim insert", []bson.D{mt.Written(0), empty, loginRows(candidate), empty, mt.Failure()}, false, 0, 0, true},
		{"persist outcome", []bson.D{mt.Written(0), empty, loginRows(candidate), empty, mt.Written(1), user, mt.Failure()}, true, 1, 0, true},
	} {
		t.Run(tc.name, func(t *testing.T) {
			f := mt.New(t, tc.replies...)
			sender := &warningSender{out: api.EmailSendResult{Accepted: tc.accepted}}
			n, err := deliverWarnings(t.Context(), deletionRun(f, now), PurgeScope{Days: 30}, deletionLabels(), sender)
			if n != tc.count || (err != nil) != tc.wantErr || len(sender.sent) != tc.calls || len(f.Commands) != len(tc.replies) {
				t.Fatalf("sent %d, calls %d, commands %d, error %v", n, len(sender.sent), len(f.Commands), err)
			}
		})
	}
}
func TestDeletionWorkersRetryAfterScheduleFailureAndStopOnCancellation(t *testing.T) {
	for _, tc := range []struct {
		name, delay                    string
		until                          time.Duration
		warningCommands, purgeCommands int
	}{
		{"before configured interval", "25", 24 * time.Millisecond, 1, 1},
		{"configured interval", "25", 25 * time.Millisecond, 3, 2},
		{"default warning interval", "0", time.Minute, 3, 1},
		{"default purge interval", "invalid", time.Hour, 3, 2},
	} {
		t.Run(tc.name, func(t *testing.T) {
			t.Setenv("USERS_DELETED_ACCOUNT_PURGE_DELAY_MS", tc.delay)
			t.Setenv("EMAIL_ACCOUNT_WARNING_CHECK_DELAY_MS", tc.delay)
			synctest.Test(t, func(t *testing.T) {
				ctx, cancel := context.WithCancel(t.Context())
				defer cancel()
				warningsCtx, stopWarnings := context.WithCancel(ctx)
				defer stopWarnings()
				retry := mt.Rows("notificationRuleConfigs", deletionSchedule(warningRule))
				warnings := mt.New(t, mt.Failure(), retry, mt.Failure())
				purge := mt.New(t, mt.Failure(), mt.Rows("notificationRuleConfigs"))
				(DeletedAccountWarning{}).Start(warningsCtx, []*jobs.NotificationRuleRegistry{{DB: warnings.DB}})
				(DeletedAccountPurge{}).Start(ctx, []*jobs.NotificationRuleRegistry{{DB: purge.DB}})
				synctest.Wait()
				first := min(tc.until, time.Minute)
				time.Sleep(first)
				synctest.Wait()
				stopWarnings()
				if tc.until > first {
					time.Sleep(tc.until - first)
					synctest.Wait()
				}
				cancel()
				synctest.Wait()
				time.Sleep(time.Hour)
				synctest.Wait()
				if len(warnings.Commands) != tc.warningCommands || len(purge.Commands) != tc.purgeCommands {
					t.Fatalf("calls before cancellation at %s: warning %d, purge %d", tc.until, len(warnings.Commands), len(purge.Commands))
				}
			})
		})
	}
}

func TestDeletionWarningRetryStopsAtPurgeDeadline(t *testing.T) {
	t.Setenv("EMAIL_ACCOUNT_WARNING_INITIAL_RETRY_DELAY_SECONDS", "invalid")
	synctest.Test(t, func(t *testing.T) {
		now := time.Now().UTC()
		for _, tc := range []struct {
			name             string
			attempt          int
			remaining, delay time.Duration
			status           string
		}{
			{"first", 1, time.Hour, time.Minute, "retry"},
			{"second", 2, time.Hour, 2 * time.Minute, "retry"},
			{"third", 3, time.Hour, 4 * time.Minute, "retry"},
			{"deadline", 3, 20 * time.Second, 20 * time.Second, "retry"},
			{"exhausted", 4, time.Hour, 0, "failed"},
			{"invalid count", 0, time.Hour, 0, "failed"},
		} {
			stamp := util.ISO(now.Add(-30*24*time.Hour + tc.remaining))
			f := mt.New(t, loginRows(bson.M{"email": "user@example.org"}), mt.Written(1), mt.Written(1))
			sender := &warningSender{out: api.Retryable("offline", 0)}
			claim := bson.M{"_id": "u:" + stamp, "userId": "u", "deletedAtIso": stamp, "attemptCount": tc.attempt}
			outcome, err := deliverWarning(t.Context(), f.DB, sender, claim, now, 30, "notice", "text")
			if outcome != -1 || err != nil {
				t.Fatalf("%s: %d, %v", tc.name, outcome, err)
			}
			fields := f.Commands[1].Lookup("updates", "0", "u", "$set").Document()
			next, _ := fields.Lookup("nextAttemptAtIso").StringValueOK()
			want := ""
			if tc.delay > 0 {
				want = util.ISO(now.Add(tc.delay))
			}
			if fields.Lookup("status").StringValue() != tc.status || next != want {
				t.Errorf("%s: %v, want %s at %s", tc.name, fields, tc.status, want)
			}
		}
	})
	if _, err := deliverWarning(t.Context(), nil, nil, bson.M{"deletedAtIso": "malformed"}, time.Now(), 30, "", ""); err == nil {
		t.Fatal("invalid episode accepted")
	}
}

type cancelPurgeScope struct {
	ProductPurge
	cancel context.CancelFunc
}

func (s cancelPurgeScope) Scope(ctx context.Context, _ *mongo.Database, _ *string) (PurgeScope, error) {
	s.cancel()
	return PurgeScope{}, ctx.Err()
}

func TestDeletionWorkersCancelBeforeOrDuringGroupLookup(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		stopped, stop := context.WithCancel(t.Context())
		stop()
		unused := mt.New(t)
		registries := []*jobs.NotificationRuleRegistry{{DB: unused.DB}}
		(DeletedAccountWarning{}).Start(stopped, registries)
		(DeletedAccountPurge{}).Start(stopped, registries)
		synctest.Wait()
		if len(unused.Commands) != 0 {
			t.Fatal("cancelled startup read schedules")
		}

		for _, key := range []string{accountPurgeRule, warningRule} {
			ctx, cancel := context.WithCancel(t.Context())
			rule := deletionSchedule(key)
			rows := mt.Rows("notificationRuleConfigs", rule)
			replies := []bson.D{rows, rows, mt.Value(rule)}
			if key == warningRule {
				replies = append(replies, mt.Rows("operatorEmailConfigurations", bson.M{"enabled": true, "credential": bson.M{}}))
			}
			f := mt.New(t, replies...)
			registries := []*jobs.NotificationRuleRegistry{deletionRegistry(t, f)}
			purge := DeletedAccountPurge{Product: cancelPurgeScope{cancel: cancel}}
			if key == warningRule {
				(DeletedAccountWarning{Purge: purge}).Start(ctx, registries)
			} else {
				purge.Start(ctx, registries)
			}
			synctest.Wait()
			stopped := errors.Is(ctx.Err(), context.Canceled)
			cancel()
			synctest.Wait()
			if !stopped {
				t.Fatalf("%s never reached group lookup", key)
			}
			for _, cmd := range f.Commands {
				if name, _ := cmd.Lookup("find").StringValueOK(); name == "users" || name == warningCollection {
					t.Fatalf("%s scanned after group lookup failed", key)
				}
			}
		}
	})
}

func TestDeletionWarningWorkerSkipsUnconfiguredDelivery(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		ctx, cancel := context.WithCancel(t.Context())
		defer cancel()
		rule := deletionSchedule(warningRule)
		rows := mt.Rows("notificationRuleConfigs", rule)
		f := mt.New(t, rows, rows, mt.Value(rule), mt.Rows("operatorEmailConfigurations"), mt.Value(rule))
		(DeletedAccountWarning{}).Start(ctx, []*jobs.NotificationRuleRegistry{deletionRegistry(t, f)})
		synctest.Wait()
		cancel()
		synctest.Wait()
		if len(f.Commands) != 5 || f.Commands[4].Lookup("update", "$set", "runState.lastRunDetail").StringValue() != "operator.email.notConfigured" {
			t.Fatalf("unconfigured delivery: %d commands", len(f.Commands))
		}
	})
}
