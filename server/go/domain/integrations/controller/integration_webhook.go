package controller

import (
	"context"
	"errors"
	"fmt"
	"io"
	"log"
	"net/http"
	"os"
	"strconv"
	"time"

	"go.mongodb.org/mongo-driver/v2/bson"
	"go.mongodb.org/mongo-driver/v2/mongo"
	"go.mongodb.org/mongo-driver/v2/mongo/options"

	changes "github.com/fssrepository/myscoutee-base/server/go/common/config/mongo"
	store "github.com/fssrepository/myscoutee-base/server/go/common/mongo"
	"github.com/fssrepository/myscoutee-base/server/go/common/util"
	accounts "github.com/fssrepository/myscoutee-base/server/go/domain/accounts/controller"
	account "github.com/fssrepository/myscoutee-base/server/go/domain/accounts/service"
	"github.com/fssrepository/myscoutee-base/server/go/domain/integrations/api"
	"github.com/fssrepository/myscoutee-base/server/go/domain/integrations/document"
	"github.com/fssrepository/myscoutee-base/server/go/domain/integrations/service"
	jobs "github.com/fssrepository/myscoutee-base/server/go/domain/notifications/service"
)

const WebhookJob = "integration-webhooks"

type webhookRow = document.IntegrationWebhookDelivery
type Watch struct {
	Configure func(context.Context, *mongo.Database, *api.IntegrationClientIdentity, io.Reader) (bson.M, int)
	Send      func(context.Context, *mongo.Database, *document.IntegrationWebhookDelivery) (int, error)
}

type WebhookWorker struct {
	Config
	Registry *jobs.NotificationRuleRegistry
	Auth     *accounts.Auth
	Retain   func(context.Context, string, *string, int) error
	slots    chan struct{}
	batch    int
}

func (c Config) WebhookWorkers(auth *accounts.Auth, registries []*jobs.NotificationRuleRegistry) []*WebhookWorker {
	read := func(name string, fallback, limit int) int {
		n, err := strconv.Atoi(os.Getenv("INTEGRATION_WEBHOOK_" + name))
		if err != nil {
			return fallback
		}
		return max(1, min(n, limit))
	}
	slots := make(chan struct{}, read("MAX_WORKER_COUNT", 100, 100))
	batch := read("DELIVERY_BATCH_SIZE", 100, 1000)
	workers := make([]*WebhookWorker, 0, len(registries))
	for _, reg := range registries {
		workers = append(workers, &WebhookWorker{Config: c, Registry: reg, Auth: auth, slots: slots, batch: batch})
	}
	return workers
}
func (w *WebhookWorker) queue() *mongo.Collection {
	return w.Registry.DB.Collection(document.IntegrationWebhookDeliveryCollection)
}
func (w *WebhookWorker) Watch(stream *changes.Changes) {
	stream.Watch(changes.Subscription{Name: WebhookJob, Collections: []string{document.IntegrationWebhookDeliveryCollection}, Fields: []string{"status", "nextAttemptAtIso"}, Run: w.wake})
}
func (w *WebhookWorker) candidates() bson.D {
	f := bson.D{{Key: "protocol", Value: "mcp-events"}}
	if w.Webhook != nil {
		f = bson.D{{Key: "protocol", Value: bson.M{"$in": bson.A{nil, "", "mcp-events"}}}}
	}
	if w.Retain == nil {
		return append(f, bson.E{Key: "status", Value: bson.M{"$in": bson.A{"PENDING", "RETRY", "SENDING"}}})
	}
	return append(f, bson.E{Key: "$or", Value: bson.A{bson.M{"status": bson.M{"$in": bson.A{"PENDING", "SENDING"}}}, bson.M{"status": "RETRY", "lastError": "throttled"}}})
}

func (w *WebhookWorker) wake(ctx context.Context) (time.Time, error) {
	var zero time.Time
	now := time.Now()
	var next webhookRow
	err := w.queue().FindOne(ctx, w.candidates(), options.FindOne().SetProjection(bson.M{"nextAttemptAtIso": 1}).SetSort(bson.D{{Key: "nextAttemptAtIso", Value: 1}})).Decode(&next)
	if errors.Is(err, mongo.ErrNoDocuments) {
		return zero, nil
	}
	if err != nil {
		return zero, err
	}
	if due := util.ParseExactInstant(next.NextAttemptAtISO); due != nil && due.After(now) {
		return *due, nil
	}
	rules, err := w.Registry.ConfiguredGroups(ctx, WebhookJob)
	if err != nil {
		return zero, err
	}
	for _, job := range rules {
		if len(w.slots) == cap(w.slots) {
			break
		}
		run, err := job.Begin(ctx, jobs.ScheduledJob, "Scheduled integration delivery started.", WebhookJob, now)
		if err != nil {
			return zero, err
		}
		if run == nil {
			continue
		}
		count, err := w.dispatch(ctx, job.Group, now)
		if err != nil {
			_, _ = run.Finish(ctx, count, "failed", "Integration delivery failed.")
			return zero, err
		}
		if _, err = run.Finish(ctx, count, "completed", "Processed pending integration deliveries."); err != nil {
			return zero, err
		}
	}
	return time.Now().Add(time.Second), nil
}

func (w *WebhookWorker) dispatch(ctx context.Context, group *string, now time.Time) (int, error) {
	limit := min(w.batch, cap(w.slots)-len(w.slots))
	if limit <= 0 {
		return 0, nil
	}
	due := append(w.candidates(), bson.E{Key: "nextAttemptAtIso", Value: bson.M{"$lte": util.ISO(now)}})
	rows, err := store.OwnerScoped(ctx, w.queue(), due, bson.D{{Key: "createdAtIso", Value: 1}}, 0, limit, func(d webhookRow) string { return d.OwnerUserID }, func(ctx context.Context, ids []string) (map[string]bool, error) {
		return account.MatchingOwners(ctx, w.Registry.DB, w.Auth.Notifications, group, ids)
	})
	if err != nil {
		return 0, err
	}
	count := 0
	for _, row := range rows {
		var permit *service.DeliveryPermit
		if row.Protocol == "mcp-events" {
			permit = callbacks.ReserveDelivery()
			if permit == nil {
				continue
			}
		}
		select {
		case w.slots <- struct{}{}:
		default:
			if permit != nil {
				permit.Close()
			}
			return count, nil
		}
		claim := bson.M{"$and": bson.A{due, bson.M{"_id": row.ID, "status": row.Status}}}
		lease := util.ISO(time.Now().Add(time.Minute))
		var d webhookRow
		err = w.queue().FindOneAndUpdate(ctx, claim, bson.M{"$set": bson.M{"status": "SENDING", "nextAttemptAtIso": lease}}, options.FindOneAndUpdate().SetReturnDocument(options.After)).Decode(&d)
		if err != nil {
			<-w.slots
			if permit != nil {
				permit.Close()
			}
			if err == mongo.ErrNoDocuments {
				continue
			}
			return count, err
		}
		count++
		go func() {
			defer func() {
				<-w.slots
				if permit != nil {
					permit.Close()
				}
			}()
			if err := w.process(ctx, &d, group, permit, row.Status == "SENDING" && w.Retain != nil, false); err != nil {
				log.Print("Could not persist integration delivery result")
			}
		}()
	}
	return count, nil
}

func (w *WebhookWorker) send(ctx context.Context, d *webhookRow, permit *service.DeliveryPermit) (int, error) {
	if d.Protocol != "mcp-events" {
		if w.Webhook == nil {
			return 0, nil
		}
		return w.Webhook.Send(ctx, w.Registry.DB, d)
	}
	a := w.Auth.MCPRealm()
	if a.DB != w.Registry.DB {
		return http.StatusGone, nil
	}
	row, err := store.One[document.MCPEventSubscription](a.DB.Collection(document.MCPEventSubscriptionCollection).FindOne(ctx, bson.M{"_id": d.SubscriptionID}))
	if err != nil {
		return 0, err
	}
	if !service.MatchingSubscription(row, d, time.Now()) {
		return http.StatusGone, nil
	}
	id := &api.IntegrationClientIdentity{OwnerUserID: row.OwnerUserID, TokenID: row.TokenID, ClientID: row.ClientID, GrantID: row.GrantID, Scope: service.MCP}
	audience, status := w.eventAccess(ctx, a, id)
	if status >= 500 {
		return 0, errors.New("authorization lookup failed")
	}
	if status != 200 {
		return http.StatusGone, nil
	}
	events := service.MCPEvents{DB: a.DB, Client: id, Audience: audience, Ownership: w.EventOwnership, Callbacks: callbacks}
	return events.Deliver(ctx, row, d, permit)
}

func (w *WebhookWorker) Retry(ctx context.Context, d *webhookRow) error {
	return w.process(ctx, d, nil, nil, false, true)
}

func (w *WebhookWorker) process(ctx context.Context, d *webhookRow, group *string, permit *service.DeliveryPermit, expired, retry bool) error {
	var status int
	var err error
	if !expired {
		status, err = w.send(ctx, d, permit)
	}
	attempts := 0
	if d.AttemptCount != nil {
		attempts = int(*d.AttemptCount)
	}
	outcome := deliveryResult(status, err, attempts, expired, retry, w.Retain != nil || retry, d.Protocol == "mcp-events", time.Now())
	filter := bson.M{"_id": d.ID}
	if !retry {
		filter["status"] = "SENDING"
		filter["nextAttemptAtIso"] = d.NextAttemptAtISO
	}
	if outcome.Status == "RETRY" && outcome.LastError != "throttled" && !retry && w.Retain != nil {
		if err = w.Retain(ctx, string(d.ID), group, int(*outcome.AttemptCount)); err != nil {
			return err
		}
	}
	fields := bson.M{"status": outcome.Status, "attemptCount": *outcome.AttemptCount, "lastError": outcome.LastError, "nextAttemptAtIso": nil}
	if outcome.NextAttemptAtISO != "" {
		fields["nextAttemptAtIso"] = outcome.NextAttemptAtISO
	}
	if outcome.Status == "SENT" {
		fields["sentAtIso"] = outcome.SentAtISO
		fields["lastError"] = nil
		delete(fields, "nextAttemptAtIso")
	}
	_, err = w.queue().UpdateOne(ctx, filter, bson.M{"$set": fields})
	d.Status, d.AttemptCount, d.LastError = outcome.Status, outcome.AttemptCount, outcome.LastError
	return err
}

func deliveryResult(status int, err error, attempts int, expired, retry, backend, mcp bool, now time.Time) webhookRow {
	n := int32(attempts)
	out := webhookRow{AttemptCount: &n, Status: "RETRY"}
	if errors.Is(err, service.ErrThrottled) {
		out.LastError = "throttled"
		if retry {
			out.LastError = "retry_worker_throttled"
		}
		out.NextAttemptAtISO = util.ISO(now.Add(time.Second))
		return out
	}
	if backend {
		n++
	}
	switch {
	case expired:
		out.LastError = "OutcomeUnknown"
	case err != nil:
		out.LastError = "IOException"
	case status == 0:
		out.Status = "FAILED"
		out.LastError = "subscription_inactive"
		return out
	case status >= 200 && status < 300:
		out.Status = "SENT"
		out.SentAtISO = util.ISO(now)
		return out
	default:
		out.LastError = fmt.Sprintf("http_%d", status)
		if mcp && status >= 400 && status < 500 && status != 429 {
			out.Status = "FAILED"
			return out
		}
	}
	if !backend {
		n++
	}
	if n >= 3 {
		out.Status = "FAILED"
		return out
	}
	delay := []time.Duration{5 * time.Second, 30 * time.Second}[max(n-1, 0)]
	if backend {
		ms, _ := strconv.Atoi(os.Getenv("OUTBOUND_RETRY_INITIAL_DELAY_MS"))
		if ms < 1 {
			ms = 60000
		}
		delay = time.Duration(ms) * time.Millisecond << max(n-1, 0)
	}
	out.NextAttemptAtISO = util.ISO(now.Add(delay))
	return out
}
