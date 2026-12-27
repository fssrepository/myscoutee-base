package controller

import (
	"context"
	"errors"
	"testing"
	"testing/synctest"
	"time"

	changes "github.com/fssrepository/myscoutee-base/server/go/common/config/mongo"
	"github.com/fssrepository/myscoutee-base/server/go/common/redis"
	"github.com/fssrepository/myscoutee-base/server/go/common/util"
	"github.com/fssrepository/myscoutee-base/server/go/domain/integrations/document"
	"github.com/fssrepository/myscoutee-base/server/go/domain/integrations/service"
	jobs "github.com/fssrepository/myscoutee-base/server/go/domain/notifications/service"
	"github.com/fssrepository/myscoutee-base/server/go/internal/accounttest"
	mt "github.com/fssrepository/myscoutee-base/server/go/internal/mongotest"
	"go.mongodb.org/mongo-driver/v2/bson"
	"go.mongodb.org/mongo-driver/v2/mongo"
)

func deliveryRows(items ...any) bson.D {
	return mt.Rows(document.IntegrationWebhookDeliveryCollection, items...)
}

func webhookWorker(t *testing.T, replies ...bson.D) (*WebhookWorker, *mt.Fixture) {
	t.Helper()
	auth, f := accounttest.NewWithSettings(t, replies...)
	f.Commands = nil // Inspect only the worker's requests.
	registry := &jobs.NotificationRuleRegistry{DB: f.DB}
	w := (Config{}).WebhookWorkers(auth, []*jobs.NotificationRuleRegistry{registry})[0]
	return w, f
}

func TestWebhookWorkerPoolSharedAcrossDatabases(t *testing.T) {
	for _, tc := range []struct {
		workers, batch  string
		capacity, limit int
	}{
		{"", "invalid", 100, 100},
		{"0", "-1", 1, 1},
		{"2", "25", 2, 25},
		{"300", "1001", 100, 1000},
	} {
		t.Setenv("INTEGRATION_WEBHOOK_MAX_WORKER_COUNT", tc.workers)
		t.Setenv("INTEGRATION_WEBHOOK_DELIVERY_BATCH_SIZE", tc.batch)
		regs := []*jobs.NotificationRuleRegistry{{}, {Demo: true}}
		workers := (Config{}).WebhookWorkers(nil, regs)
		if len(workers) != 2 || workers[0].slots != workers[1].slots || cap(workers[1].slots) != tc.capacity || workers[0].batch != tc.limit || workers[1].Registry != regs[1] {
			t.Fatal(tc)
		}
		workers[0].Watch(&changes.Changes{})
	}
}

func TestWebhookIdlePollingAndScheduledDelivery(t *testing.T) {
	t.Setenv("INTEGRATION_WEBHOOK_MAX_WORKER_COUNT", "1")
	now := time.Now().UTC().Truncate(time.Second)
	next := now.Add(time.Hour)
	due := deliveryRows(webhookRow{NextAttemptAtISO: util.ISO(now.Add(-time.Hour))})
	later := deliveryRows(webhookRow{NextAttemptAtISO: util.ISO(next)})
	enabled := bson.M{"ruleKey": WebhookJob, "enabled": true, "triggerKind": "timed", "timing": bson.M{"mode": "interval", "time": "00:00", "timezone": "UTC", "intervalAmount": 1, "intervalUnit": "minutes"}}
	rule := mt.Rows("notificationRules", enabled)
	claim := mt.Value(enabled)
	fail := mt.Failure()
	for _, tc := range []struct {
		name         string
		replies      []bson.D
		full, failed bool
		outcome      string
	}{
		{"idle", []bson.D{deliveryRows()}, false, false, "idle"},
		{"no deadline", []bson.D{deliveryRows(webhookRow{}), mt.Rows("notificationRules")}, false, false, "poll"},
		{"later", []bson.D{later}, false, false, "later"},
		{"queue read", []bson.D{fail}, false, true, ""},
		{"schedule read", []bson.D{due, fail}, false, true, ""},
		{"no slots", []bson.D{due, rule}, true, false, "poll"},
		{"rule read", []bson.D{due, rule, fail}, false, true, ""},
		{"rule removed", []bson.D{due, rule, mt.Rows("notificationRules")}, false, false, "poll"},
		{"failed dispatch", []bson.D{due, rule, rule, claim, fail, claim}, false, true, "failed"},
		{"failed finish", []bson.D{due, rule, rule, claim, deliveryRows(), fail}, false, true, "completed"},
		{"empty after claim", []bson.D{due, rule, rule, claim, deliveryRows(), claim}, false, false, "completed"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			w, f := webhookWorker(t, tc.replies...)
			// Suppress external telemetry just as the outbox worker tests do.
			w.Registry.Redis = redis.New("127.0.0.1:0")
			if err := w.Registry.Redis.Close(); err != nil {
				t.Fatal(err)
			}
			if tc.full {
				w.slots <- struct{}{}
			}
			before := time.Now()
			when, err := w.wake(t.Context())
			if (err != nil) != tc.failed || len(f.Commands) != len(tc.replies) {
				t.Fatalf("observed %d commands, err %v", len(f.Commands), err)
			}
			filter := f.Commands[0].Lookup("filter").Document()
			if filter.Lookup("protocol").StringValue() != "mcp-events" || f.Commands[0].Lookup("sort", "nextAttemptAtIso").AsInt64() != 1 {
				t.Fatal("incorrect idle lookup")
			}
			if tc.failed || tc.outcome == "idle" {
				if !when.IsZero() {
					t.Fatal("unexpected wake", when)
				}
			} else if tc.outcome == "later" {
				if !when.Equal(next) {
					t.Fatal(when, next)
				}
			} else if when.Before(before.Add(time.Second)) || when.After(time.Now().Add(time.Second)) {
				t.Fatal("unexpected poll time", when)
			}
			if tc.outcome == "completed" || tc.outcome == "failed" {
				set := f.Commands[len(f.Commands)-1].Lookup("update", "$set").Document()
				if set.Lookup("runState.currentStatus").StringValue() != tc.outcome {
					t.Fatal(set)
				}
			}
		})
	}
}

// The Java Base IntegrationWebhookService counts transient failures. The
// product's Java service also counts successful sends. Template registers
// the shared worker directly, while Server installs RegisterWebhookRetries.
func TestWebhookAttemptAccounting(t *testing.T) {
	t.Setenv("OUTBOUND_RETRY_INITIAL_DELAY_MS", "125")
	now := time.Unix(100, 0)
	for _, tc := range []struct {
		name             string
		status           int
		err              error
		attempts         int
		expired, backend bool
		state, detail    string
		count            int32
		delay            time.Duration
	}{
		{"local throttling", 0, service.ErrThrottled, 1, false, true, "RETRY", "throttled", 1, time.Second},
		{"expired lease", 0, nil, 1, true, true, "RETRY", "OutcomeUnknown", 2, 250 * time.Millisecond},
		{"transport failure", 0, errors.New("private detail"), 0, false, true, "RETRY", "IOException", 1, 125 * time.Millisecond},
		{"redirect", 302, nil, 0, false, false, "RETRY", "http_302", 1, 5 * time.Second},
		{"429", 429, nil, 1, false, true, "RETRY", "http_429", 2, 250 * time.Millisecond},
		{"permanent rejection", 413, nil, 1, false, true, "FAILED", "http_413", 2, 0},
		{"last retry", 503, nil, 2, false, true, "FAILED", "http_503", 3, 0},
		{"success", 204, nil, 0, false, true, "SENT", "", 1, 0},
		{"template success", 204, nil, 0, false, false, "SENT", "", 0, 0},
		{"template inactive", 0, nil, 0, false, false, "FAILED", "subscription_inactive", 0, 0},
		{"template transient error", 0, errors.New("temporary"), 0, false, false, "RETRY", "IOException", 1, 5 * time.Second},
	} {
		t.Run(tc.name, func(t *testing.T) {
			got := deliveryResult(tc.status, tc.err, tc.attempts, tc.expired, false, tc.backend, true, now)
			if got.Status != tc.state || got.LastError != tc.detail || *got.AttemptCount != tc.count {
				t.Fatal(got)
			}
			if tc.delay != 0 && got.NextAttemptAtISO != util.ISO(now.Add(tc.delay)) || tc.delay == 0 && got.NextAttemptAtISO != "" {
				t.Fatal("unexpected retry time", got.NextAttemptAtISO)
			}
			if (tc.state == "SENT") != (got.SentAtISO == util.ISO(now)) {
				t.Fatal("incorrect send time", got.SentAtISO)
			}
		})
	}
}

func TestDeliveryPersistsLeaseBoundOutcome(t *testing.T) {
	t.Setenv("OUTBOUND_RETRY_INITIAL_DELAY_MS", "")
	for _, tc := range []struct {
		name                                        string
		status                                      int
		expired, retry, retainFailure, writeFailure bool
		want                                        string
		retain                                      int
	}{
		{"success", 200, false, false, false, false, "SENT", 0},
		{"inactive", 0, false, false, false, false, "FAILED", 0},
		{"remote failed", 503, false, false, false, false, "RETRY", 1},
		{"unknown outcome", 0, true, false, false, false, "RETRY", 1},
		{"manual retry", 500, false, true, false, false, "RETRY", 0},
		{"retain failed", 500, false, false, true, false, "SENDING", 1},
		{"write failed", 202, false, false, false, true, "", 0},
	} {
		t.Run(tc.name, func(t *testing.T) {
			reply := mt.Written(1)
			if tc.writeFailure {
				reply = mt.Failure()
			}
			w, f := webhookWorker(t, reply)
			row := webhookRow{ID: "id", Status: "SENDING", NextAttemptAtISO: "lease", AttemptCount: new(int32(1))}
			sent, retained := 0, 0
			w.Webhook = &Watch{Send: func(_ context.Context, db *mongo.Database, d *webhookRow) (int, error) {
				if d != &row || db != f.DB {
					t.Fatal("wrong delivery")
				}
				sent++
				return tc.status, nil
			}}
			w.Retain = func(_ context.Context, id string, group *string, n int) error {
				if id != "id" || group == nil || *group != "group" || n != 2 {
					t.Fatal("wrong retry task")
				}
				retained++
				if tc.retainFailure {
					return errors.New("retention failed")
				}
				return nil
			}
			var err error
			if tc.retry {
				err = w.Retry(t.Context(), &row)
			} else {
				err = w.process(t.Context(), &row, new("group"), nil, tc.expired, false)
			}
			wantSends := 1
			if tc.expired {
				wantSends = 0
			}
			if (err != nil) != (tc.retainFailure || tc.writeFailure) || sent != wantSends || retained != tc.retain {
				t.Fatal(err, sent, retained)
			}
			if tc.retainFailure {
				if len(f.Commands) != 0 || row.Status != "SENDING" {
					t.Fatal("updated before retaining")
				}
				return
			}
			if tc.writeFailure {
				return
			}
			update := f.Commands[0].Lookup("updates", "0").Document()
			filter, set := update.Lookup("q").Document(), update.Lookup("u", "$set").Document()
			if filter.Lookup("_id").StringValue() != "id" || set.Lookup("status").StringValue() != tc.want || row.Status != tc.want || set.Lookup("attemptCount").AsInt64() != 2 {
				t.Fatal(update)
			}
			if tc.retry {
				if filter.Lookup("status").Type != 0 || filter.Lookup("nextAttemptAtIso").Type != 0 {
					t.Fatal("explicit retry reused old lease")
				}
			} else if filter.Lookup("status").StringValue() != "SENDING" || filter.Lookup("nextAttemptAtIso").StringValue() != "lease" {
				t.Fatal(filter)
			}
			if tc.want == "SENT" && (set.Lookup("lastError").Type != bson.TypeNull || set.Lookup("sentAtIso").StringValue() == "" || set.Lookup("nextAttemptAtIso").Type != 0) {
				t.Fatal(set)
			}
			if tc.want == "RETRY" && util.ParseExactInstant(set.Lookup("nextAttemptAtIso").StringValue()) == nil {
				t.Fatal("missing next retry")
			}
		})
	}
}

func TestEventsRecheckRealmAndAuthorizationBeforeSending(t *testing.T) {
	ctx := t.Context()
	row := webhookRow{ID: "event", Protocol: "mcp-events", OwnerUserID: "user", SubscriptionID: "sub", SubscriptionGeneration: "generation", EventType: service.OperatorAttention, ResourceExternalID: "node"}
	w, _ := webhookWorker(t)
	w.Registry.DB = mt.New(t).DB
	if status, err := w.send(ctx, &row, nil); status != 410 || err != nil {
		t.Fatal("cross-realm delivery", status, err)
	}
	if status, err := w.send(ctx, &webhookRow{Protocol: "unknown"}, nil); status != 0 || err != nil {
		t.Fatal("unknown protocol", status, err)
	}
	expiry := time.Now().Add(time.Hour)
	subscription := mt.Rows(document.MCPEventSubscriptionCollection, document.MCPEventSubscription{
		ID: "sub", OwnerUserID: "user", Enabled: true, ExpiresAt: &expiry, Generation: "generation", Name: row.EventType, ResourceID: "node", GrantID: "grant", ClientID: "manual", TokenID: "manual",
	})
	grant := mt.Rows(document.MCPAuthorizationCollection, document.MCPAuthorization{ID: "grant", OwnerUserID: "user", ClientID: "manual", TokenID: "manual"})
	token := mt.Rows(document.IntegrationTokenCollection, document.IntegrationToken{ID: "manual", OwnerUserID: "user", Scope: service.MCP, ExpiresAtISO: util.ISO(expiry)})
	profile := func(mode string) bson.D {
		return mt.Rows("users", bson.M{"userId": "user", "operator": true, "integrationAccess": bson.M{"mcp": "FULL", "clients": bson.M{"manual": mode}}})
	}
	full := profile("FULL")
	for _, tc := range []struct {
		name    string
		replies []bson.D
		failed  bool
	}{
		{"lookup", []bson.D{mt.Failure()}, true},
		{"removed", []bson.D{mt.Rows(document.MCPEventSubscriptionCollection)}, false},
		{"endpoint read", []bson.D{subscription, mt.Failure()}, true},
		{"grant read", []bson.D{subscription, endpoint(), mt.Failure()}, true},
		{"revoked", []bson.D{subscription, endpoint(), mt.Rows(document.MCPAuthorizationCollection)}, false},
		{"missing client", []bson.D{subscription, endpoint(), grant, token, full, mt.Rows("users")}, false},
		{"downgraded", []bson.D{subscription, endpoint(), grant, token, full, profile("READ")}, false},
		{"no delivery secret", []bson.D{subscription, endpoint(), grant, token, full, full}, false},
	} {
		t.Run(tc.name, func(t *testing.T) {
			w, f := webhookWorker(t, tc.replies...)
			status, err := w.send(t.Context(), &row, nil)
			if (err != nil) != tc.failed || (!tc.failed && status != 410) || (tc.failed && status != 0) || len(f.Commands) != len(tc.replies) {
				t.Fatal(status, err, len(f.Commands))
			}
			if f.Commands[0].Lookup("filter", "_id").StringValue() != "sub" {
				t.Fatal("wrong subscription")
			}
		})
	}
}

func TestWebhookDispatchClaimBoundaries(t *testing.T) {
	t.Setenv("INTEGRATION_WEBHOOK_MAX_WORKER_COUNT", "1")
	owners := mt.Rows("users", bson.M{"userId": "member"})
	pending := deliveryRows(webhookRow{ID: "event", OwnerUserID: "member", Status: "PENDING"})
	for _, tc := range []struct {
		name         string
		replies      []bson.D
		full, failed bool
	}{
		{"no slot", nil, true, false},
		{"owner lookup", []bson.D{pending, mt.Failure()}, false, true},
		{"missing owner", []bson.D{pending, mt.Rows("users")}, false, false},
		{"other worker claimed", []bson.D{pending, owners, mt.Value(nil)}, false, false},
		{"storage error", []bson.D{pending, owners, mt.Failure()}, false, true},
	} {
		t.Run(tc.name, func(t *testing.T) {
			w, f := webhookWorker(t, tc.replies...)
			w.Webhook = &Watch{Send: func(context.Context, *mongo.Database, *webhookRow) (int, error) {
				t.Error("unclaimed webhook was sent")
				return 0, nil
			}}
			if tc.full {
				w.slots <- struct{}{}
			}
			n, err := w.dispatch(t.Context(), nil, time.Now())
			if n != 0 || (err != nil) != tc.failed || (len(w.slots) > 0) != tc.full || len(f.Commands) != len(tc.replies) {
				t.Fatal(n, err, len(w.slots), len(f.Commands))
			}
		})
	}
}

func TestClaimedWebhookCompletesAndReleasesCapacity(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		pending := webhookRow{ID: "event", OwnerUserID: "member", Status: "PENDING"}
		claimed := pending
		claimed.Status = "SENDING"
		claimed.NextAttemptAtISO = util.ISO(time.Now().Add(time.Minute))
		w, f := webhookWorker(t, deliveryRows(pending), mt.Rows("users", bson.M{"userId": "member"}), mt.Value(claimed), mt.Written(1))
		sent := 0
		w.Webhook = &Watch{Send: func(_ context.Context, db *mongo.Database, d *webhookRow) (int, error) {
			if d.ID != claimed.ID || db != f.DB || d.Status != "SENDING" {
				t.Error("lost lease")
			}
			sent++
			return 204, nil
		}}
		w.Retain = func(context.Context, string, *string, int) error { t.Error("retained successful delivery"); return nil }
		count, err := w.dispatch(t.Context(), nil, time.Now())
		synctest.Wait()
		if err != nil || count != 1 || sent != 1 || len(w.slots) != 0 || len(f.Commands) != 4 {
			t.Fatal(count, err, sent, len(w.slots), len(f.Commands))
		}
		filter := f.Commands[0].Lookup("filter").Document()
		if filter.Lookup("$or", "1", "lastError").StringValue() != "throttled" || filter.Lookup("protocol", "$in", "2").StringValue() != "mcp-events" {
			t.Fatal("incorrect retry ownership", filter)
		}
		claim := f.Commands[2]
		if claim.Lookup("query", "$and", "1", "status").StringValue() != "PENDING" || claim.Lookup("update", "$set", "nextAttemptAtIso").StringValue() != claimed.NextAttemptAtISO {
			t.Fatal(claim)
		}
		if f.Commands[3].Lookup("updates", "0", "u", "$set", "status").StringValue() != "SENT" {
			t.Fatal("did not persist delivery")
		}
	})
}

func TestDispatchReleasesMCPPermitOnEveryExit(t *testing.T) {
	t.Setenv("INTEGRATION_WEBHOOK_MAX_WORKER_COUNT", "1")
	for _, tc := range []struct {
		name, protocol string
		busy, occupied bool
		replies        []bson.D
		outcome        string
	}{
		{"callback capacity exhausted", "mcp-events", true, false, nil, ""},
		{"other group filled last slot", "mcp-events", false, true, nil, ""},
		{"product queue filled last slot", "", false, true, nil, ""},
		{"claim lost", "mcp-events", false, false, []bson.D{mt.Value(nil)}, ""},
		{"expired subscription", "mcp-events", false, false, []bson.D{mt.Rows(document.MCPEventSubscriptionCollection), mt.Written(1)}, "FAILED"},
		{"subscription lookup and save failed", "mcp-events", false, false, []bson.D{mt.Failure(), mt.Failure()}, "RETRY"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			synctest.Test(t, func(t *testing.T) {
				// Keep capacity independent of the process-wide callback rate.
				saved := callbacks
				callbacks = service.NewCallbacks(4, 4, 1)
				defer func() { callbacks = saved }()
				var held *service.DeliveryPermit
				if tc.busy {
					held = callbacks.ReserveDelivery()
					if held == nil {
						t.Fatal("expected available permit")
					}
				}
				row := webhookRow{ID: "event", SubscriptionID: "sub", OwnerUserID: "member", Protocol: tc.protocol, Status: "PENDING"}
				replies := []bson.D{deliveryRows(row), mt.Rows("users", bson.M{"userId": "member", "workspaceGroupId": "space"})}
				wantStarted := 0
				if tc.outcome != "" {
					wantStarted = 1
					row.Status = "SENDING"
					row.NextAttemptAtISO = util.ISO(time.Now().Add(time.Minute))
					replies = append(replies, mt.Value(row))
				}
				replies = append(replies, tc.replies...)
				w, f := webhookWorker(t, replies...)
				if tc.protocol == "" {
					w.Webhook = &Watch{}
				}
				w.Auth.Notifications.Workspaces = func(context.Context, *mongo.Database, []string) (map[string]jobs.Workspace, error) {
					// Capacity can change after the queue read, before the claim.
					if tc.occupied {
						w.slots <- struct{}{}
					}
					return nil, nil
				}
				started, err := w.dispatch(t.Context(), nil, time.Now())
				synctest.Wait()
				if err != nil || started != wantStarted || (len(w.slots) != 0) != tc.occupied || len(f.Commands) != len(replies) {
					t.Fatal(err, started, len(w.slots), len(f.Commands))
				}
				if held != nil {
					held.Close()
				}
				p := callbacks.ReserveDelivery()
				if p == nil {
					t.Fatal("callback capacity leaked")
				}
				p.Close()
				if tc.outcome != "" {
					status := f.Commands[len(f.Commands)-1].Lookup("updates", "0", "u", "$set", "status").StringValue()
					if status != tc.outcome {
						t.Fatal(status)
					}
				}
			})
		})
	}
}

func TestLocalThrottleDoesNotScheduleAnotherWorker(t *testing.T) {
	w, f := webhookWorker(t, mt.Written(1))
	w.Webhook = &Watch{Send: func(context.Context, *mongo.Database, *webhookRow) (int, error) { return 0, service.ErrThrottled }}
	w.Retain = func(context.Context, string, *string, int) error { t.Fatal("retained local throttle"); return nil }
	row := webhookRow{ID: "event", Status: "SENDING", AttemptCount: new(int32(1))}
	if err := w.process(t.Context(), &row, nil, nil, false, false); err != nil {
		t.Fatal(err)
	}
	saved := f.Commands[0].Lookup("updates", "0", "u", "$set").Document()
	if saved.Lookup("status").StringValue() != "RETRY" || saved.Lookup("lastError").StringValue() != "throttled" || saved.Lookup("attemptCount").AsInt64() != 1 {
		t.Fatal(saved)
	}
}
