package service

import (
	"context"
	"strings"
	"testing"
	"testing/synctest"
	"time"

	"github.com/fssrepository/myscoutee-base/server/go/common/util"
	"github.com/fssrepository/myscoutee-base/server/go/domain/media/document"
	jobs "github.com/fssrepository/myscoutee-base/server/go/domain/notifications/service"
	mt "github.com/fssrepository/myscoutee-base/server/go/internal/mongotest"
	"go.mongodb.org/mongo-driver/v2/bson"
)

func TestDeletionRejectsInvalidScopesAndKeepsGlobalReceipts(t *testing.T) {
	f := mt.New(t, mt.Written(1))
	p := MediaDeletionProcessor{DB: f.DB}
	refs := []string{"/api/media/private?key=private/audio/u/chat/record.ogg"}
	for _, group := range []string{" ", strings.Repeat("x", 513)} {
		if p.Enqueue(t.Context(), &group, refs) == nil {
			t.Fatal("invalid group")
		}
	}
	if err := p.Enqueue(t.Context(), nil, refs); err != nil {
		t.Fatal(err)
	}
	update := f.Commands[0].Lookup("updates", "0").Document()
	if update.Lookup("q", "_id").StringValue() != util.ReceiptID("null\nprivate/audio/u/chat/record.ogg") || update.Lookup("u", "$setOnInsert", "baseGroupId").Type != bson.TypeNull {
		t.Fatal(update)
	}
}

func TestDeletionDatabaseFailuresStopProcessing(t *testing.T) {
	rows := mt.Rows(document.MediaDeletions, document.MediaDeletion{ID: "intent", Key: "key", Attempts: 1})
	for _, tc := range []struct {
		name           string
		replies        []bson.D
		deleted, retry bool
	}{
		{"expired", nil, false, false},
		{"claim", []bson.D{mt.Written(0), rows}, false, false},
		{"read claim", []bson.D{mt.Written(0), rows, mt.Written(1)}, false, false},
		{"acknowledge", []bson.D{mt.Written(0), rows, mt.Written(1), rows}, true, false},
		{"record failure", []bson.D{mt.Written(0), rows, mt.Written(1), rows}, true, true},
	} {
		t.Run(tc.name, func(t *testing.T) {
			f := mt.New(t, append(tc.replies, mt.Failure())...)
			store := new(memoryStore)
			if tc.retry {
				store.failures = []DeleteFailure{{"key", "Busy"}}
			}
			p := MediaDeletionProcessor{DB: f.DB, Store: store, SeparateRetryQueue: true}
			got, err := p.Process(t.Context(), nil, time.Now(), "", "")
			if err == nil || got != (DeletionResult{}) || len(f.Commands) != len(tc.replies)+1 || (len(store.batch) > 0) != tc.deleted {
				t.Fatal(got, err, store.batch)
			}
		})
	}
}

func TestDeletionWorkerOnlyFinishesOwnedRuns(t *testing.T) {
	t.Setenv("ADMIN_STATS_ENABLED", "false")
	started := time.Unix(1700000000, 0)
	stamp := util.ISO(started)
	rules := func(items ...any) bson.D { return mt.Rows("notificationRuleConfigs", items...) }
	state := func(status, at string) bson.D {
		return rules(bson.M{"ruleKey": DeletionJob, "runState": bson.M{"currentStatus": status, "startedAtIso": at}})
	}
	for _, tc := range []struct {
		name  string
		reply bson.D
		fail  bool
	}{
		{"read failure", mt.Failure(), true}, {"absent", rules(), false}, {"no run", rules(bson.M{"ruleKey": DeletionJob}), false},
		{"replaced", state("running", "other"), false}, {"stopped", state("completed", stamp), false},
	} {
		t.Run(tc.name, func(t *testing.T) {
			f := mt.New(t, tc.reply)
			w := MediaDeletionWorker{Registry: &jobs.NotificationRuleRegistry{DB: f.DB}}
			if err := w.Run(t.Context(), "owner", started); (err != nil) != tc.fail || len(f.Commands) != 1 {
				t.Fatal(err, f.Commands)
			}
		})
	}
	row := mt.Rows(document.MediaDeletions, document.MediaDeletion{ID: "intent", Key: "object"})
	for _, tc := range []struct {
		name, detail string
		replies      []bson.D
		fail         bool
	}{
		{"database", "failed", []bson.D{mt.Failure()}, false},
		{"storage", "storage.failed", []bson.D{mt.Written(0), row, mt.Written(1), row, mt.Written(1)}, false},
		{"idle", "completed", []bson.D{mt.Written(0), mt.Rows(document.MediaDeletions)}, false},
		{"finish error", "completed", []bson.D{mt.Written(0), mt.Rows(document.MediaDeletions)}, true},
	} {
		t.Run(tc.name, func(t *testing.T) {
			replies := append([]bson.D{state("running", stamp)}, tc.replies...)
			finish := mt.Value(bson.M{"ruleKey": DeletionJob})
			if tc.fail {
				finish = mt.Failure()
			}
			f := mt.New(t, append(replies, finish)...)
			s := &memoryStore{failures: []DeleteFailure{{"object", "AccessDenied"}}}
			w := MediaDeletionWorker{MediaDeletionProcessor: MediaDeletionProcessor{DB: f.DB, Store: s}, Registry: &jobs.NotificationRuleRegistry{DB: f.DB}}
			if err := w.Run(t.Context(), "owner", started); (err != nil) != tc.fail {
				t.Fatal(err)
			}
			cmd := f.Commands[len(f.Commands)-1]
			fields := cmd.Lookup("update", "$set").Document()
			if cmd.Lookup("query", "runState.startedAtIso").StringValue() != stamp || fields.Lookup("runState.lastRunDetail").StringValue() != "media.deletion."+tc.detail || fields.Lookup("runState.lastRunUser").StringValue() != "owner" {
				t.Fatal(cmd)
			}
		})
	}
}

func TestDeletionWorkersRetryTicksAndStop(t *testing.T) {
	t.Setenv("ADMIN_STATS_ENABLED", "false")
	f := mt.New(t, mt.Failure())
	if w, err := StartDeletionWorkers(t.Context(), []*jobs.NotificationRuleRegistry{{DB: f.DB}}, nil, true); err == nil || len(w) != 0 {
		t.Fatal(w, err)
	}
	for _, delay := range []string{"invalid", "0", "10"} {
		t.Run(delay, func(t *testing.T) {
			t.Setenv("MEDIA_DELETION_CHECK_DELAY_MS", delay)
			synctest.Test(t, func(t *testing.T) {
				ctx, cancel := context.WithCancel(t.Context())
				defer cancel()
				rule := bson.M{"ruleKey": DeletionJob, "enabled": true, "triggerKind": "timed", "timing": bson.M{"mode": "interval", "time": "00:00", "timezone": "UTC", "intervalMinutes": 1}}
				disabled := bson.M{"ruleKey": DeletionJob, "enabled": false, "baseGroupId": "off"}
				rules := func(items ...any) bson.D { return mt.Rows("notificationRuleConfigs", items...) }
				f := mt.New(t, mt.Written(1), mt.Failure(), rules(disabled, rule), rules(rule), mt.Value(rule), mt.Written(0), mt.Rows(document.MediaDeletions), mt.Value(rule))
				workers, err := StartDeletionWorkers(ctx, []*jobs.NotificationRuleRegistry{{DB: f.DB}}, new(memoryStore), true)
				if err != nil || len(workers) != 1 || !workers[0].SeparateRetryQueue {
					t.Fatal(workers, err)
				}
				synctest.Wait()
				interval := 10 * time.Second
				if delay == "10" {
					interval = 10 * time.Millisecond
				}
				time.Sleep(interval)
				synctest.Wait()
				cancel()
				synctest.Wait()
				if len(f.Commands) != 8 || f.Commands[7].Lookup("update", "$set", "runState.lastRunDetail").StringValue() != "media.deletion.completed" {
					t.Fatal(f.Commands)
				}
			})
		})
	}
}

func TestDeletionRetryCompletesWithoutReassigningTask(t *testing.T) {
	row := mt.Rows(document.MediaDeletions, bson.M{"_id": "one", "key": "private/audio/user/room/clip", "attempts": 2})
	f := mt.New(t, mt.Written(0), row, mt.Written(1), row, mt.Written(1))
	p := MediaDeletionProcessor{DB: f.DB, Store: &memoryStore{}, SeparateRetryQueue: true}
	result, err := p.Process(t.Context(), nil, time.Now(), "batch", "")
	if err != nil || result.Deleted != 1 || result.Failed != 0 {
		t.Fatal(result, err)
	}
	claim := f.Commands[2].Lookup("updates", "0").Document()
	if claim.Lookup("q", "retryTaskId").StringValue() != "batch" || claim.Lookup("u", "$set", "retryTaskId").Type != 0 {
		t.Fatal(claim)
	}
}
func TestDeletionStopsBeforeOrDuringTick(t *testing.T) {
	for _, before := range []bool{false, true} {
		ctx, cancel := context.WithCancel(t.Context())
		if before {
			cancel()
		}
		called := false
		runDeletionChecks(ctx, []func(context.Context) error{func(context.Context) error { called = true; cancel(); return context.Canceled }}, time.Hour)
		cancel()
		if called == before {
			t.Fatal("wrong tick count")
		}
	}
}
