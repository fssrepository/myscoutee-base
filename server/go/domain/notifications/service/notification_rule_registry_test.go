package service

import (
	"testing"
	"time"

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
