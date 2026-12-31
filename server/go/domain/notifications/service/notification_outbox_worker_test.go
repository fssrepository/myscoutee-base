package service

import (
	"context"
	"encoding/json"
	"errors"
	accounts "github.com/fssrepository/myscoutee-base/server/go/domain/accounts/api"
	"github.com/fssrepository/myscoutee-base/server/go/internal/testhttp"
	"net/http"
	"slices"
	"testing"
	"time"

	"github.com/fssrepository/myscoutee-base/server/go/common/redis"
	platform "github.com/fssrepository/myscoutee-base/server/go/domain/platform/service"
	"github.com/fssrepository/myscoutee-base/server/go/internal/mongotest"
	"go.mongodb.org/mongo-driver/v2/bson"
	"go.mongodb.org/mongo-driver/v2/mongo"
)

// Mirrors the wake-up and inactive Firebase cases in NotificationOutboxWorkerServiceTest.
func TestWorkerWakeupRespectsGroupRuleAndDueTime(t *testing.T) {
	enabled := notificationRows(bson.M{"ruleKey": outboxRule, "enabled": true})
	pending := notificationRows(bson.M{"_id": "later"})
	empty, failed := notificationRows(), mongotest.Failure()
	later := time.Now().UTC().Truncate(time.Second).Add(36 * time.Hour)
	future := notificationRows(bson.M{"due": later})
	for _, tc := range []struct {
		name                           string
		replies                        []bson.D
		settings                       int
		failPolicy, wantErr, scheduled bool
	}{
		{"read rule failed", []bson.D{failed}, 0, false, true, false},
		{"rule removed", []bson.D{empty}, 0, false, false, false},
		{"unconfigured", []bson.D{notificationRows(bson.M{"ruleKey": outboxRule})}, 0, false, false, false},
		{"disabled", []bson.D{notificationRows(bson.M{"enabled": false})}, 0, false, false, false},
		{"empty group", []bson.D{enabled, empty}, 0, false, false, false},
		{"pending query failed", []bson.D{enabled, failed}, 0, false, true, false},
		{"policy unavailable", []bson.D{enabled, pending}, 1, true, true, false},
		{"due lookup failed", []bson.D{enabled, pending, failed}, 1, false, true, false},
		{"pending later", []bson.D{enabled, pending, empty, empty, future}, 1, false, false, true},
		{"no upcoming deliveries", []bson.D{enabled, pending, empty, empty, empty}, 1, false, false, false},
		{"due rule lookup failed", []bson.D{enabled, pending, pending, failed}, 1, false, true, false},
		{"rule switched off during lookup", []bson.D{enabled, pending, pending, empty, future, empty}, 1, false, false, true},
		{"schedule read failed", []bson.D{enabled, pending, empty, failed}, 1, false, true, false},
		{"invalid due time", []bson.D{enabled, pending, empty, notificationRows(bson.M{"due": "bad date"})}, 1, false, true, false},
	} {
		t.Run(tc.name, func(t *testing.T) {
			r, commands := notificationFixture(t, append([]bson.D{notificationCount(1), notificationModified(1)}, tc.replies...)...)
			group := "workspace"
			calls := 0
			w := outboxWorker{registry: r, group: &group, enabled: func() bool { return false }}
			w.routing.Parameters = func(_ context.Context, db *mongo.Database, g *string) (bson.M, error) {
				calls++
				if db != r.DB || g == nil || *g != group {
					t.Fatal("policy for wrong group")
				}
				if tc.failPolicy {
					return nil, errors.New("policy read failed")
				}
				return bson.M{"firebaseWindowStartHour": int32(0), "firebaseWindowEndHour": int32(24)}, nil
			}
			next, err := w.tick(t.Context(), JobRule{r, &group, outboxRule})
			if (err != nil) != tc.wantErr || calls != tc.settings || len(*commands) != len(tc.replies)+2 {
				t.Fatalf("next=%v err=%v policies=%d commands=%d", next, err, calls, len(*commands))
			}
			if tc.scheduled && !next.Equal(later) || !tc.scheduled && !next.IsZero() {
				t.Fatal(next)
			}
			if len(*commands) > 3 {
				q := (*commands)[3].Lookup("filter").Document()
				if q.Lookup("baseGroupId").StringValue() != group || q.Lookup("status").StringValue() != "pending" {
					t.Fatal(q)
				}
			}
		})
	}
}

func TestOutboxScheduledRunPersistsOutcome(t *testing.T) {
	row := bson.M{"ruleKey": outboxRule, "enabled": true, "triggerKind": "timed", "timing": bson.M{"mode": "interval", "time": "00:00", "timezone": "UTC", "intervalAmount": 1, "intervalUnit": "minutes"}}
	rule, claim := notificationRows(row), notificationResult(row)
	candidate := bson.M{"_id": "inbox-only", "firebaseDeliveryRequested": false, "lockedUntil": "lease"}
	pending := notificationRows(candidate)
	empty, fail := notificationRows(), mongotest.Failure()
	count, write := notificationCount(1), notificationModified(1)
	for _, tc := range []struct {
		name      string
		replies   []bson.D
		status    string
		processed int64
		wantErr   bool
	}{
		{"no eligible items", []bson.D{empty, claim, empty, empty}, "completed", 0, false},
		{"item already claimed", []bson.D{pending, notificationResult(nil), claim, empty, empty}, "completed", 0, false},
		{"inbox only", []bson.D{pending, notificationResult(candidate), write, notificationCount(0), write, claim, empty, empty}, "completed", 1, false},
		{"lease failed", []bson.D{pending, fail, claim}, "failed", 0, true},
		{"candidate read failed", []bson.D{fail, claim}, "failed", 0, true},
		{"save failed", []bson.D{pending, notificationResult(candidate), fail, count, write, claim}, "failed", 0, true},
		{"job finish failed", []bson.D{empty, fail}, "completed", 0, true},
	} {
		t.Run(tc.name, func(t *testing.T) {
			replies := append([]bson.D{count, write, rule, pending, pending, rule, rule, claim}, tc.replies...)
			r, cmds := notificationFixture(t, replies...)
			// Telemetry is best effort. A closed client never connects to Redis.
			r.Redis = redis.New("127.0.0.1:0")
			if err := r.Redis.Close(); err != nil {
				t.Fatal(err)
			}
			w := outboxWorker{registry: r, enabled: func() bool { return false }, routing: Routing{Parameters: func(context.Context, *mongo.Database, *string) (bson.M, error) {
				return bson.M{"firebaseWindowStartHour": int32(0), "firebaseWindowEndHour": int32(24)}, nil
			}}}
			next, err := w.tick(t.Context(), JobRule{r, nil, outboxRule})
			if !next.IsZero() || (err != nil) != tc.wantErr || len(*cmds) != len(replies) {
				t.Fatalf("next=%v err=%v commands=%d/%d", next, err, len(*cmds), len(replies))
			}
			q := (*cmds)[8].Lookup("filter").Document()
			if q.Lookup("firebaseDeliveryRequested", "$ne").Type != bson.TypeNull || len(q.Lookup("$or").Array()) == 0 {
				t.Fatal(q)
			}
			finish := len(replies) - 1
			if !tc.wantErr {
				finish -= 2
			}
			fields := (*cmds)[finish].Lookup("update", "$set").Document()
			if fields.Lookup("runState.lastRunStatus").StringValue() != tc.status || fields.Lookup("runState.lastRunCount").AsInt64() != tc.processed {
				t.Fatal(fields)
			}
		})
	}
}

func TestWorkerSelectsOnlyUnlockedCandidatesInTheDeliveryWindow(t *testing.T) {
	p := pushPolicy{batch: 8, workers: 1, start: 8, end: 17, lease: time.Minute}
	for _, hour := range []int{7, 8, 17} {
		r, cmds := notificationFixture(t, notificationRows(bson.M{"_id": ""}, bson.M{"_id": "claimed"}), notificationResult(nil))
		w := outboxWorker{registry: r, enabled: func() bool { return true }}
		now := time.Date(2030, 1, 1, hour, 0, 0, 0, time.UTC)
		if n, err := w.sendDue(t.Context(), w.pending(), p, now); n != 0 || err != nil {
			t.Fatal(n, err)
		}
		query := (*cmds)[1].Lookup("query").Document()
		requested := query.Lookup("firebaseDeliveryRequested")
		if hour == 8 && requested.Type != 0 || hour != 8 && (requested.Type != bson.TypeBoolean || requested.Boolean()) {
			t.Fatal(query)
		}
		if query.Lookup("_id").StringValue() != "claimed" || query.Lookup("status").StringValue() != "pending" || query.Lookup("$and").Array().Index(0).Document().Lookup("$or").Array().Index(1).Document().Lookup("lockedUntil", "$lte").StringValue() != now.Format(time.RFC3339) {
			t.Fatal(query)
		}
	}
}

func TestWorkerResumesAtFirstUncheckpointedDevice(t *testing.T) {
	ctx := t.Context()
	var sent []string
	gateway := huaweiFixture(t, func(r *http.Request) (*http.Response, error) {
		if r.URL.String() == huaweiTokenURL {
			return testhttp.JSON(200, `{"access_token":"grant","expires_in":"3600"}`), nil
		}
		var body struct{ Message struct{ Token []string } }
		if err := json.NewDecoder(r.Body).Decode(&body); err != nil || len(body.Message.Token) != 1 {
			t.Fatal(body, err)
		}
		sent = append(sent, body.Message.Token[0])
		code := "80000000"
		switch len(sent) {
		case 2:
			code = "80200001"
		case 3:
			code = "80300007"
		}
		return testhttp.JSON(200, `{"code":"`+code+`"}`), nil
	})
	hashes := map[string]string{"phone": digest("hms:first"), "tablet": digest("hms:second")}
	member := accounts.Recipient{UserID: "user", HasDeliveryLocation: true, Devices: []accounts.Device{
		{DeviceID: "phone", Token: "hms:first", Enabled: true}, {DeviceID: "tablet", Token: "hms:second", Enabled: true},
	}}
	item := &pushItem{ID: "push", LockedUntil: "lease", Title: "Update", Body: "News", FirebaseDeliveryRequested: new(true), FirebaseDevices: map[string]map[string]string{"user": hashes}}
	saved := notificationRows(bson.M{"completedPushHashes": bson.A{hashes["phone"]}})
	r, cmds := notificationFixture(t, notificationModified(1), saved, notificationRows(bson.M{}), mongotest.Failure(), mongotest.Failure())
	w := outboxWorker{registry: r, enabled: func() bool { return false }, chunk: 1, huawei: gateway}
	w.routing.InboxAccounts = func(bool) accounts.DeliveryAccounts {
		return &notificationAccounts{users: []accounts.Recipient{member}}
	}
	var removed int
	w.removeInvalid = func(_ context.Context, ids []string, bad map[string]bool) (int, int, error) {
		if !slices.Equal(ids, []string{"user"}) || len(bad) != 1 || !bad["hms:second"] {
			t.Fatal(ids, bad)
		}
		removed++
		return 0, 0, nil
	}
	success, failure, err := w.deliver(ctx, item)
	if err == nil || success != 1 || failure != 0 || removed != 0 {
		t.Fatal(success, failure, err)
	}
	write := (*cmds)[0].Lookup("updates").Array().Index(0).Document()
	done := write.Lookup("u", "$addToSet", "completedPushHashes", "$each").Array()
	if done.Index(0).StringValue() != hashes["phone"] || write.Lookup("q", "lockedUntil").StringValue() != item.LockedUntil {
		t.Fatal(write)
	}
	item.TokenSuccessCount, item.TokenFailureCount = &success, &failure
	success, failure, err = w.deliver(ctx, item)
	if err != nil || success != 1 || failure != 1 || removed != 1 || !slices.Equal(sent, []string{"first", "second", "second"}) {
		t.Fatal(success, failure, removed, sent, err)
	}
	for _, reason := range []string{"missing checkpoint", "query failed"} {
		if _, _, err := w.deliver(ctx, item); err == nil || len(sent) != 3 {
			t.Fatal(reason, sent, err)
		}
	}
	item.TokenSuccessCount, item.TokenFailureCount = nil, nil
	if _, _, err := w.deliver(ctx, item); err == nil || len(sent) != 4 {
		t.Fatal("continued after checkpoint could not be saved", sent, err)
	}
}

type cleanupAccounts struct {
	notificationAccounts
}

func (a *cleanupAccounts) RemoveInvalidPushTokens(_ context.Context, ids []string, bad map[string]bool) (*accounts.TokenCleanup, error) {
	if !slices.Equal(ids, []string{"me"}) || !bad["expired"] {
		return nil, errors.New("wrong cleanup scope")
	}
	return &accounts.TokenCleanup{RemovedTokens: 2, ChangedUsers: 1}, a.err
}

func TestOutboxWorkerUsesTheRegistryAccountScope(t *testing.T) {
	r, cmds := notificationFixture(t, mongotest.Failure(), notificationRows(bson.M{"ruleKey": outboxRule, "baseGroupId": "g"}), notificationCount(0), notificationModified(1), notificationRows())
	r.Demo = true
	ctx := t.Context()
	ids, bad := []string{"me"}, map[string]bool{"expired": true}
	cleanup := func(_ context.Context, db *mongo.Database, users []string, tokens map[string]bool) (int, int, error) {
		if db != r.DB || !slices.Equal(users, ids) || !tokens["expired"] {
			t.Fatal("cleanup scope")
		}
		return 3, 1, nil
	}
	w := newOutboxWorker(r, &platform.DeploymentFirebaseRuntime{}, func() bool { return false }, nil, cleanup, Routing{})
	if _, err := w.messaging(ctx, true); err == nil {
		t.Fatal("demo obtained a real client")
	}
	if removed, changed, err := w.removeInvalid(ctx, ids, bad); removed != 3 || changed != 1 || err != nil {
		t.Fatal(removed, changed, err)
	}
	if at, err := w.runGroups(ctx); !at.IsZero() || err == nil {
		t.Fatal("missing registry error", at, err)
	}
	if at, err := w.runGroups(ctx); !at.IsZero() || err != nil || len(*cmds) != 5 || (*cmds)[4].Lookup("filter", "baseGroupId").StringValue() != "g" {
		t.Fatal(at, err, len(*cmds))
	}
	a := &cleanupAccounts{}
	routing := Routing{InboxAccounts: func(demo bool) accounts.DeliveryAccounts {
		if !demo {
			t.Fatal("wrong account provider")
		}
		return a
	}}
	w = newOutboxWorker(r, nil, nil, nil, nil, routing)
	if n, changed, err := w.removeInvalid(ctx, ids, bad); n != 2 || changed != 1 || err != nil {
		t.Fatal(n, changed, err)
	}
	a.err = errors.New("offline")
	if n, changed, err := w.removeInvalid(ctx, ids, bad); n != 0 || changed != 0 || err != a.err {
		t.Fatal(n, changed, err)
	}
}

func TestOutboxGroupsPreserveEarliestWakeupOnError(t *testing.T) {
	now := time.Now()
	due := []time.Time{{}, now.Add(time.Hour), now.Add(time.Minute), now.Add(2 * time.Hour)}
	failed := errors.New("tick failed")
	calls := 0
	earliest, err := runOutboxGroups(make([]JobRule, len(due)+2), func(JobRule) (time.Time, error) {
		calls++
		if calls > len(due) {
			return time.Time{}, failed
		}
		return due[calls-1], nil
	})
	if err != failed || calls != len(due)+1 || !earliest.Equal(now.Add(time.Minute)) {
		t.Fatal(earliest, err, calls)
	}
}
