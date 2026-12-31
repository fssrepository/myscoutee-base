package service

import (
	"testing"
	"time"

	"github.com/fssrepository/myscoutee-base/server/go/common/redis"
	"github.com/fssrepository/myscoutee-base/server/go/common/util"
	"github.com/fssrepository/myscoutee-base/server/go/domain/notifications/document"
	"github.com/fssrepository/myscoutee-base/server/go/internal/mongotest"
	"go.mongodb.org/mongo-driver/v2/bson"
)

func notificationFixture(t *testing.T, replies ...bson.D) (*NotificationRuleRegistry, *[]bson.Raw) {
	t.Helper()
	fixture := mongotest.New(t, replies...)
	return &NotificationRuleRegistry{DB: fixture.DB, ClearRetry: true}, &fixture.Commands
}

func notificationRows(items ...any) bson.D {
	return mongotest.Rows("notificationRuleConfigs", items...)
}

func notificationResult(value any) bson.D {
	return mongotest.Value(value)
}

func TestRuleSnapshotDeduplicatesWithinGroupsAndRefreshesAfterSave(t *testing.T) {
	entry := bson.M{"ruleKey": "digest", "baseGroupId": "g", "enabled": true}
	global := bson.M{"ruleKey": "digest", "enabled": true}
	r, commands := notificationFixture(t,
		notificationRows(entry, global, entry, bson.M{"ruleKey": "other"}),
		notificationRows(entry), notificationResult(entry), notificationRows(global))
	for i := 0; i < 2; i++ {
		jobs, err := r.ConfiguredGroups(t.Context(), "digest")
		if err != nil || len(jobs) != 2 || jobs[0].Group == nil || *jobs[0].Group != "g" || jobs[1].Group != nil {
			t.Fatal(jobs, err)
		}
	}
	if len(*commands) != 1 {
		t.Fatal("snapshot was not reused")
	}
	ok, err := r.SaveRules(t.Context(), new("g"), []document.NotificationRuleConfig{{RuleKey: " digest ", Enabled: new(false)}}, "operator", func(k string) bool { return k == "digest" })
	if err != nil || !ok {
		t.Fatal(ok, err)
	}
	cmd := (*commands)[2]
	if cmd.Lookup("query", "ruleKey").StringValue() != "digest" || cmd.Lookup("query", "baseGroupId").StringValue() != "g" || cmd.Lookup("update", "$set", "updatedUser").StringValue() != "operator" {
		t.Fatal(cmd)
	}
	jobs, err := r.ConfiguredGroups(t.Context(), "digest")
	if err != nil || len(jobs) != 1 || jobs[0].Group != nil || len(*commands) != 4 {
		t.Fatalf("stale snapshot %v %v", jobs, err)
	}
}

func TestRuleOrderingAndPartialEdits(t *testing.T) {
	known := bson.M{"ruleKey": "local", "priority": 1}
	rules := notificationRows(bson.M{"ruleKey": "z"}, bson.M{"ruleKey": "b", "priority": 1}, known, bson.M{"ruleKey": " "})
	r, commands := notificationFixture(t, rules, rules, notificationResult(known))
	got, err := r.Rules(t.Context(), nil)
	if err != nil || len(got) != 3 || got[0].RuleKey != "b" || got[1].RuleKey != "local" || got[2].RuleKey != "z" {
		t.Fatal(got, err)
	}
	if ok, err := r.SaveRules(t.Context(), nil, nil, "", nil); err != nil || !ok {
		t.Fatal(ok, err)
	}
	ok, err := r.SaveRules(t.Context(), nil, []document.NotificationRuleConfig{{RuleKey: " "}, {RuleKey: "local"}, {RuleKey: "missing"}}, "", nil)
	if ok || err != nil || len(*commands) != 3 || r.generation.Load() != 1 {
		t.Fatalf("partial edit %v %v, %d commands", ok, err, len(*commands))
	}
	if (*commands)[2].Lookup("update", "$set", "updatedUser").StringValue() != "notification-registry" {
		t.Fatal("missing audit actor")
	}
}

func TestJobOwnershipProgressAndPendingClaims(t *testing.T) {
	const name = "admin-telemetry"
	started := time.Date(2026, 1, 1, 12, 30, 0, 0, time.UTC)
	stamp := util.ISO(started)
	rule := bson.M{"ruleKey": name, "manualRunEnabled": true, "runState": bson.M{"pendingClaimedCount": 7}}
	write := bson.D{{Key: "ok", Value: 1}, {Key: "n", Value: 1}, {Key: "nModified", Value: 1}}
	r, commands := notificationFixture(t, notificationResult(rule), notificationResult(rule), notificationResult(rule), notificationResult(rule), write, notificationResult(rule))
	job := JobRule{Registry: r, Group: new("group"), Key: name}
	run, err := job.Begin(t.Context(), ManualJob, "", "operator", started)
	if err != nil || run == nil || run.trigger() != "manual" {
		t.Fatal(run, err)
	}
	if err := run.Progress(t.Context(), -1, ""); err != nil {
		t.Fatal(err)
	}
	if err := run.Progress(t.Context(), 150, "almost"); err != nil {
		t.Fatal(err)
	}
	if count, err := run.ClaimPending(t.Context()); err != nil || count != 7 {
		t.Fatal(count, err)
	}
	if err := run.RestorePending(t.Context(), ""); err != nil {
		t.Fatal(err)
	}
	if saved, err := run.Finish(t.Context(), -3, "", " done "); err != nil || saved == nil {
		t.Fatal(saved, err)
	}
	cmds := *commands
	if len(cmds) != 6 {
		t.Fatalf("%d commands", len(cmds))
	}
	if cmds[0].Lookup("query", "enabled").Type != 0 || cmds[0].Lookup("update", "$unset", "runState.lastRetryAttempt").Type == 0 {
		t.Fatal(cmds[0])
	}
	for _, i := range []int{1, 2, 3, 5} {
		q := cmds[i].Lookup("query").Document()
		if q.Lookup("runState.startedAtIso").StringValue() != stamp || q.Lookup("runState.currentStatus").StringValue() != "running" || q.Lookup("baseGroupId").StringValue() != "group" {
			t.Fatalf("unscoped update %s", q)
		}
	}
	for i, want := range []int64{0, 99, 100} {
		idx := []int{1, 2, 5}[i]
		if got := cmds[idx].Lookup("update", "$set", "runState.progressPercent").AsInt64(); got != want {
			t.Errorf("progress %d", got)
		}
	}
	restore := cmds[4].Lookup("updates").Array().Index(0).Document()
	if restore.Lookup("q", "runState.pendingClaimStartedAtIso").StringValue() != stamp {
		t.Fatal(restore)
	}
	finish := cmds[5].Lookup("update").Document()
	if finish.Lookup("$set", "runState.lastRunCount").AsInt64() != 0 || finish.Lookup("$set", "runState.pendingClaimedCount").AsInt64() != 0 || finish.Lookup("$push", "runHistory", "$slice").AsInt64() != 12 || r.generation.Load() != 1 {
		t.Fatal(finish)
	}
}

func TestSchedulerRechecksEnabledStateAndLastRunBeforeClaim(t *testing.T) {
	now := time.Date(2026, 9, 2, 6, 50, 0, 0, time.UTC)
	const last = "2026-09-02T06:49:51Z"
	current := bson.M{"ruleKey": "admin-telemetry", "enabled": true, "triggerKind": "timed", "timing": bson.M{"mode": "interval", "time": "00:00", "timezone": "UTC", "intervalAmount": 1, "intervalUnit": "minutes"}, "runState": bson.M{"lastRunAtIso": last}}
	for _, tc := range []struct {
		name  string
		fresh bson.M
		calls int
	}{
		{"disabled after snapshot", bson.M{"enabled": false}, 2},
		{"already claimed", current, 3},
	} {
		t.Run(tc.name, func(t *testing.T) {
			r, commands := notificationFixture(t, notificationRows(current), notificationRows(tc.fresh), notificationResult(nil))
			job := JobRule{Registry: r, Key: "admin-telemetry"}
			if due, err := job.Due(t.Context(), now.Add(-time.Second)); due || err != nil {
				t.Fatal(due, err)
			}
			if run, err := job.Begin(t.Context(), ScheduledJob, "", "scheduler", now); run != nil || err != nil {
				t.Fatal(run, err)
			}
			if len(*commands) != tc.calls {
				t.Fatalf("calls=%d, expected %d", len(*commands), tc.calls)
			}
			if tc.calls == 3 {
				filter := (*commands)[2].Lookup("query").Document()
				if filter.Lookup("runState.lastRunAtIso").StringValue() != last || !filter.Lookup("enabled").Boolean() {
					t.Fatal(filter)
				}
			}
		})
	}
}

func TestRuleReactivationStartsAtSaveTimeOnlyOnce(t *testing.T) {
	for _, tc := range []struct {
		name          string
		before, after *bool
		starts        *string
		reset         bool
	}{
		{"activation", new(false), new(true), new(""), true},
		{"legacy", new(false), new(true), nil, false},
		{"unchanged", new(true), new(true), new("2026-01-01T00:00:00Z"), false},
		{"disabled", new(false), new(false), new(""), false},
		{"unset", nil, new(true), new(""), false},
	} {
		t.Run(tc.name, func(t *testing.T) {
			rule := document.NotificationRuleConfig{RuleKey: "digest", Enabled: tc.before, RunState: &document.RunState{ScheduleStartsAtISO: tc.starts}}
			saved := rule
			saved.Enabled = tc.after
			r, cmds := notificationFixture(t, notificationRows(rule), notificationResult(saved), notificationResult(saved), notificationRows(saved))
			ok, err := r.SaveRules(t.Context(), nil, []document.NotificationRuleConfig{saved, saved}, "operator", nil)
			if !ok || err != nil || len(*cmds) != 4 {
				t.Fatal(ok, err, *cmds)
			}
			for i := 1; i <= 2; i++ {
				fields := (*cmds)[i].Lookup("update", "$set").Document()
				start := fields.Lookup("runState.scheduleStartsAtIso")
				if (start.Type != 0) != (tc.reset && i == 1) || start.Type != 0 && start.StringValue() != fields.Lookup("updatedDate").StringValue() {
					t.Fatal(fields)
				}
			}
		})
	}
}

func TestRulePersistenceFailures(t *testing.T) {
	rule := document.NotificationRuleConfig{RuleKey: "digest"}
	current := notificationRows(rule)
	for _, tc := range []struct {
		name     string
		replies  []bson.D
		ok, fail bool
	}{
		{"read", []bson.D{mongotest.Failure()}, false, true},
		{"write", []bson.D{current, mongotest.Failure()}, false, true},
		{"removed", []bson.D{current, notificationResult(nil)}, false, false},
		{"reload", []bson.D{current, notificationResult(rule), mongotest.Failure()}, true, true},
	} {
		t.Run(tc.name, func(t *testing.T) {
			r, cmds := notificationFixture(t, tc.replies...)
			ok, err := r.SaveRules(t.Context(), nil, []document.NotificationRuleConfig{rule}, "", nil)
			if ok != tc.ok || (err != nil) != tc.fail || len(*cmds) != len(tc.replies) {
				t.Fatal(ok, err, *cmds)
			}
		})
	}
}

func TestJobFinishRecognizesOnlyItsOwnRecordedOutcome(t *testing.T) {
	started := time.Unix(1700000000, 0)
	stamp := util.ISO(started)
	state := func(at, status string) bson.D {
		return notificationRows(bson.M{"ruleKey": "digest", "runState": bson.M{"currentStatus": status, "startedAtIso": at}})
	}
	for _, tc := range []struct {
		name        string
		after       bson.D
		match, fail bool
	}{
		{"retry", state(stamp, "completed"), true, false},
		{"replaced", state("later", "completed"), false, false},
		{"other outcome", state(stamp, "failed"), false, false},
		{"removed", notificationRows(), false, false},
		{"no state", notificationRows(bson.M{"ruleKey": "digest"}), false, false},
		{"read error", mongotest.Failure(), false, true},
	} {
		t.Run(tc.name, func(t *testing.T) {
			r, cmds := notificationFixture(t, notificationResult(nil), tc.after)
			run := JobRun{JobRule: JobRule{Registry: r, Key: "digest"}, Actor: "worker", Config: &document.NotificationRuleConfig{}, Started: started}
			saved, err := run.Finish(t.Context(), -1, "", "")
			if (err != nil) != tc.fail || (saved != nil) != tc.match || len(*cmds) != 2 || r.generation.Load() != 0 {
				t.Fatal(saved, err, *cmds)
			}
			if (*cmds)[0].Lookup("update", "$set", "runState.lastRunCount").AsInt64() != 0 {
				t.Fatal((*cmds)[0])
			}
		})
	}
	for _, status := range []string{"failed", "skipped", "completed"} {
		rule := bson.M{"manualRunEnabled": true}
		r, cmds := notificationFixture(t, notificationResult(rule), notificationResult(rule))
		r.Redis = redis.New("127.0.0.1:0")
		if err := r.Redis.Close(); err != nil {
			t.Fatal(err)
		}
		job := JobRule{Registry: r, Key: "digest"}
		run, err := job.Begin(t.Context(), ManualJob, "", "scheduler", time.Time{})
		if err != nil || run == nil || run.Started.IsZero() || run.trigger() != "scheduled" {
			t.Fatal(run, err)
		}
		if got, err := run.Finish(t.Context(), 1, status, "done"); err != nil || got == nil || r.generation.Load() != 1 || len(*cmds) != 2 {
			t.Fatal(got, err, *cmds)
		}
	}
}

func TestPendingCountRequiresAClaimAndNonzeroDelta(t *testing.T) {
	r, cmds := notificationFixture(t, mongotest.Written(1), notificationResult(nil), notificationResult(bson.M{}), mongotest.Failure())
	for _, delta := range []int{0, -2} {
		if err := AdjustPendingCount(t.Context(), r.DB, nil, "digest", delta, ""); err != nil {
			t.Fatal(err)
		}
	}
	if len(*cmds) != 1 || (*cmds)[0].Lookup("updates", "0", "u", "1", "$set", "runState.pendingCountUnit").StringValue() != "records" {
		t.Fatal(*cmds)
	}
	run := JobRun{JobRule: JobRule{Registry: r, Key: "digest"}, Started: time.Now()}
	for i := range 3 {
		if n, err := run.ClaimPending(t.Context()); n != 0 || (err != nil) != (i == 2) {
			t.Fatal(i, n, err)
		}
	}
}

func TestScheduledAdmissionRechecksCurrentRuleBeforeWrite(t *testing.T) {
	now := time.Date(2026, 1, 1, 12, 0, 0, 0, time.UTC)
	due := bson.M{"ruleKey": "digest", "enabled": true, "triggerKind": "timed", "timing": bson.M{"mode": "interval", "time": "00:00", "timezone": "UTC", "intervalMinutes": 10}}
	for _, tc := range []struct {
		name    string
		current bson.D
		fail    bool
	}{
		{"storage", mongotest.Failure(), true},
		{"removed", notificationRows(), false},
		{"unset", notificationRows(bson.M{"ruleKey": "digest"}), false},
		{"disabled", notificationRows(bson.M{"enabled": false}), false},
		{"no longer scheduled", notificationRows(bson.M{"enabled": true, "triggerKind": "manual"}), false},
	} {
		t.Run(tc.name, func(t *testing.T) {
			r, commands := notificationFixture(t, notificationRows(bson.M{"ruleKey": "digest", "baseGroupId": "another"}, due), tc.current)
			job := JobRule{Registry: r, Key: "digest"}
			run, err := job.Begin(t.Context(), ScheduledJob, "", "scheduler", now)
			if (err != nil) != tc.fail || run != nil || len(*commands) != 2 {
				t.Fatal(run, err, len(*commands))
			}
		})
	}
}

func TestScheduleLookupRetriesAfterStorageError(t *testing.T) {
	r, cmds := notificationFixture(t, mongotest.Failure(), notificationRows())
	if jobs, err := r.ConfiguredGroups(t.Context(), "digest"); err == nil || jobs != nil {
		t.Fatal(jobs, err)
	}
	for range 2 {
		if jobs, err := r.ConfiguredGroups(t.Context(), "digest"); err != nil || len(jobs) != 0 {
			t.Fatal(jobs, err)
		}
	}
	if len(*cmds) != 2 {
		t.Fatal("empty schedule not cached")
	}
}

func TestScheduleInvalidationDuringLoadDiscardsStaleRules(t *testing.T) {
	r, commands := notificationFixture(t, notificationRows(bson.M{"ruleKey": "fresh"}))
	sub := r.scheduleSubscription()
	loads := 0
	got, err := r.scheduleSnapshot(func() ([]document.NotificationRuleConfig, error) {
		loads++
		if loads == 1 {
			sub.BeforeWakeup()
			return []document.NotificationRuleConfig{{RuleKey: "stale"}}, nil
		}
		return nil, nil
	})
	if err != nil || got == nil || len(got) != 0 || loads != 2 {
		t.Fatal(got, err, loads)
	}
	sub.Disconnect()
	if at, err := sub.Run(t.Context()); err != nil || !at.IsZero() {
		t.Fatal(at, err)
	}
	if jobs, err := r.ConfiguredGroups(t.Context(), "fresh"); err != nil || len(jobs) != 1 || len(*commands) != 1 {
		t.Fatal(jobs, err)
	}
}

func TestQueuedAdmissionAndPendingCountOwnership(t *testing.T) {
	ctx := t.Context()
	r, cmds := notificationFixture(t, mongotest.Written(1), notificationRows(bson.M{"ruleKey": "other"}), notificationRows(bson.M{"enabled": true}), mongotest.Failure())
	if err := AdjustPendingCount(ctx, r.DB, nil, "", 1, "items"); err != nil {
		t.Fatal(err)
	}
	if err := AdjustPendingCount(ctx, r.DB, nil, "digest", 1, "items"); err != nil || len(*cmds) != 1 || (*cmds)[0].Lookup("updates", "0", "u", "1", "$set", "runState.pendingCountUnit").StringValue() != "items" {
		t.Fatal(err)
	}
	r.ClearRetry = false
	j := JobRule{Registry: r, Key: "digest"}
	if due, err := j.Due(ctx, time.Now()); err != nil || due {
		t.Fatal(due, err)
	}
	if run, err := j.Begin(ctx, QueuedJob, "", "worker", time.Now()); err == nil || run != nil || (*cmds)[3].Lookup("update", "$unset").Type != 0 {
		t.Fatal(run, err)
	}
	run := JobRun{JobRule: j, Actor: "worker", Config: &document.NotificationRuleConfig{ManualRunEnabled: new(false)}}
	if run.trigger() != "scheduled" {
		t.Fatal("non-manual worker classified as manual")
	}
	r.Redis = redis.New("127.0.0.1:0")
	if err := r.Redis.Close(); err != nil {
		t.Fatal(err)
	}
	run.Key = "admin-telemetry"
	tags := map[string]string{}
	run.record(ctx, "failed", tags)
	if tags["trigger"] != "scheduled" {
		t.Fatal("failure telemetry dropped")
	}
}
