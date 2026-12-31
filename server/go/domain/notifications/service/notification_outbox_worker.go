package service

import (
	"context"
	"errors"
	"maps"
	"os"
	"slices"
	"strconv"
	"strings"
	"sync"
	"time"

	"go.mongodb.org/mongo-driver/v2/bson"
	"go.mongodb.org/mongo-driver/v2/mongo"
	"go.mongodb.org/mongo-driver/v2/mongo/options"

	"github.com/fssrepository/myscoutee-base/server/go/common/bootstrap"
	mongoconfig "github.com/fssrepository/myscoutee-base/server/go/common/config/mongo"
	store "github.com/fssrepository/myscoutee-base/server/go/common/mongo"
	"github.com/fssrepository/myscoutee-base/server/go/common/util"
	accounts "github.com/fssrepository/myscoutee-base/server/go/domain/accounts/api"
	admin "github.com/fssrepository/myscoutee-base/server/go/domain/administration/api"
	telemetry "github.com/fssrepository/myscoutee-base/server/go/domain/administration/service"
	"github.com/fssrepository/myscoutee-base/server/go/domain/notifications/document"
	push "github.com/fssrepository/myscoutee-base/server/go/domain/platform/api"
	platform "github.com/fssrepository/myscoutee-base/server/go/domain/platform/service"
)

type pushItem = document.NotificationOutboxItem
type pushClient interface {
	Send(context.Context, push.PushMessage) error
	SendAll(context.Context, []push.PushMessage) (push.FirebaseBatchSendResult, error)
	SendMulticast(context.Context, push.PushMulticast) (push.FirebaseBatchSendResult, error)
}

type outboxWorker struct {
	registry      *NotificationRuleRegistry
	group         *string
	messaging     func(context.Context, bool) (pushClient, error)
	enabled       func() bool
	connected     func(bool, string, string) bool
	removeInvalid func(context.Context, []string, map[string]bool) (int, int, error)
	huawei        *HuaweiPushDelivery
	chunk         int
	routing       Routing
}

func (w outboxWorker) outbox() Outbox {
	group := ""
	if w.group != nil {
		group = *w.group
	}
	return Outbox{Routing: w.routing, DB: w.registry.DB, Firebase: w.enabled(), Demo: w.registry.Demo, Group: group}
}

func (w outboxWorker) queue() *mongo.Collection {
	return w.registry.DB.Collection(document.NotificationOutboxItemCollection)
}

func pushLease(item *pushItem) bson.M {
	return bson.M{"_id": item.ID, "status": "running", "lockedUntil": item.LockedUntil}
}

func pushPayload(item *pushItem) (map[string]string, *push.WebPush) {
	p := maps.Clone(item.Payload)
	if p == nil {
		p = map[string]string{}
	}
	first := util.FirstNonBlank
	name := first(p["productName"], p["product_name"])
	logo := first(p["productLogoUrl"], p["product_logo_url"])
	icon := func(v string) string {
		switch strings.ToLower(strings.TrimPrefix(v, "/")) {
		case "", "assets/logo/heart.webp", "assets/logo/heart.png":
			return logo
		}
		return v
	}
	fields := map[string]string{"type": item.NotificationType, "title": first(item.Title, p["title"], name), "body": item.Body, "url": first(item.ClickURL, p["url"], "/game"), "tag": first(item.Tag, p["tag"], item.NotificationType), "icon": icon(first(item.IconURL, p["icon"])), "badge": icon(first(item.BadgeURL, p["badge"]))}
	delete(p, "icon")
	delete(p, "badge")
	for k, v := range fields {
		if strings.TrimSpace(v) != "" {
			p[k] = strings.TrimSpace(v)
		}
	}
	urgency := "normal"
	for _, kind := range []string{"chat", "invite", "asset-review"} {
		if strings.Contains(item.NotificationType, kind) {
			urgency = "high"
		}
	}
	return p, &push.WebPush{Title: p["title"], Body: first(item.Body, p["body"], "You have a new notification."), Icon: p["icon"], Badge: p["badge"], Tag: p["tag"], TimestampMillis: time.Now().UnixMilli(), Urgency: urgency, Link: p["url"]}
}

func (w outboxWorker) recipients(item *pushItem) []string {
	if item.FirebaseDeliveryRequested != nil {
		var ids []string
		for id, devices := range item.FirebaseDevices {
			if len(devices) > 0 {
				ids = append(ids, id)
			}
		}
		slices.Sort(ids)
		return ids
	}
	ids := util.DistinctIDs(item.RecipientUserIDs)
	chat := util.FirstNonBlank(item.EntityID, item.Payload["chatId"])
	if item.NotificationType == "chat-message" && chat != "" && w.connected != nil {
		ids = slices.DeleteFunc(ids, func(id string) bool { return w.connected(w.registry.Demo, chat, id) })
	}
	return ids
}

func (w outboxWorker) registrations(ctx context.Context, item *pushItem, ids []string, progress bool) ([3][]string, error) {
	var groups [3][]string
	if len(ids) == 0 {
		return groups, nil
	}
	sender := util.FirstNonBlank(item.Payload["senderUserId"], item.Payload["actorUserId"], item.CreatedUser)
	profiles, ids, err := w.outbox().deliveryProfiles(ctx, ids, sender)
	if err != nil {
		return groups, err
	}
	completed := map[string]bool{}
	if progress {
		var state struct {
			Hashes []string `bson:"completedPushHashes"`
		}
		err = w.queue().FindOne(ctx, pushLease(item), options.FindOne().SetProjection(bson.M{"completedPushHashes": 1})).Decode(&state)
		if err != nil || state.Hashes == nil {
			return groups, errors.New("push delivery checkpoint unavailable")
		}
		for _, hash := range state.Hashes {
			completed[hash] = true
		}
	}
	return pushDestinations(item, ids, profiles, completed), nil
}

func pushDestinations(item *pushItem, ids []string, profiles map[string]accounts.Recipient, completed map[string]bool) (groups [3][]string) {
	seen := map[string]bool{}
	for _, id := range ids {
		eachAddress(profiles[id], func(device, address string) {
			provider := 0
			if strings.HasPrefix(address, "hms:") {
				provider = 1
			} else if strings.HasPrefix(address, "ios:") {
				provider = 2
			}
			hash := digest(address)
			// A registration rotated after enqueue must never receive the older message.
			if item.FirebaseDeliveryRequested == nil && provider != 0 || item.FirebaseDeliveryRequested != nil && item.FirebaseDevices[id][device] != hash || seen[address] || completed[hash] {
				return
			}
			seen[address] = true
			groups[provider] = append(groups[provider], address)
		})
	}
	return groups
}

type batchDelivery struct {
	success, failure int32
	invalid          map[string]bool
}

func (w outboxWorker) batch(ctx context.Context, item *pushItem, provider int, addresses []string) (batchDelivery, error) {
	payload, web := pushPayload(item)
	result := batchDelivery{invalid: map[string]bool{}}
	if provider == 1 {
		tokens := make([]string, len(addresses))
		for i, address := range addresses {
			tokens[i] = strings.TrimPrefix(address, "hms:")
		}
		invalid, err := w.huawei.Send(ctx, tokens, web.Title, web.Body)
		if err != nil {
			return result, err
		}
		for token := range invalid {
			result.invalid["hms:"+token] = true
		}
		result.success, result.failure = int32(len(tokens)-len(invalid)), int32(len(invalid))
		return result, nil
	}
	firebase, err := w.messaging(ctx, w.registry.Demo)
	if err != nil {
		return result, err
	}
	var response push.FirebaseBatchSendResult
	if provider != 2 && item.DeliveryStrategy == "direct" {
		messages := make([]push.PushMessage, len(addresses))
		for i, token := range addresses {
			messages[i] = push.PushMessage{Token: token, Data: payload, WebPush: web}
		}
		response, err = firebase.SendAll(ctx, messages)
	} else {
		response, err = firebase.SendMulticast(ctx, push.PushMulticast{Tokens: addresses, Data: payload, WebPush: web})
	}
	// SendAll and SendMulticast return the confirmed prefix on transport failure.
	for i, entry := range response.Responses {
		if !entry.Successful && (entry.ErrorCode == "UNREGISTERED" || entry.ErrorCode == "INVALID_ARGUMENT") && i < len(addresses) {
			result.invalid[addresses[i]] = true
		}
	}
	result.success, result.failure = response.SuccessCount, response.FailureCount
	return result, err
}

func (w outboxWorker) checkpoint(ctx context.Context, item *pushItem, done []string, success, failure int32) error {
	hashes := make([]string, len(done))
	for i, token := range done {
		hashes[i] = digest(token)
	}
	row, err := w.queue().UpdateOne(ctx, pushLease(item), bson.M{"$set": bson.M{"tokenSuccessCount": success, "tokenFailureCount": failure}, "$addToSet": bson.M{"completedPushHashes": bson.M{"$each": hashes}}})
	if err != nil {
		return err
	}
	if row.MatchedCount != 1 {
		return errors.New("push delivery lease expired")
	}
	return nil
}

func (w outboxWorker) deliver(ctx context.Context, item *pushItem) (int32, int32, error) {
	if item.FirebaseDeliveryRequested != nil && !*item.FirebaseDeliveryRequested {
		return 0, 0, nil
	}
	if item.DeliveryStrategy == "topic" && strings.TrimSpace(item.TopicName) != "" {
		firebase, err := w.messaging(ctx, w.registry.Demo)
		if err != nil {
			return 0, 0, err
		}
		data, web := pushPayload(item)
		err = firebase.Send(ctx, push.PushMessage{Topic: strings.TrimSpace(item.TopicName), Data: data, WebPush: web})
		return 1, 0, err
	}
	ids := w.recipients(item)
	var success, failure int32
	if item.TokenSuccessCount != nil {
		success = *item.TokenSuccessCount
	}
	if item.TokenFailureCount != nil {
		failure = *item.TokenFailureCount
	}
	groups, err := w.registrations(ctx, item, ids, success+failure > 0)
	if err != nil {
		return 0, 0, err
	}
	remaining := len(groups[0]) + len(groups[1]) + len(groups[2])
	var failed error
	for provider, devices := range groups {
		for chunk := range slices.Chunk(devices, w.chunk) {
			result, sendErr := w.batch(ctx, item, provider, chunk)
			if sendErr != nil {
				failed = sendErr
				confirmed := int(result.success + result.failure)
				if confirmed == 0 {
					break
				}
				chunk = chunk[:confirmed]
			}
			success += result.success
			failure += result.failure
			remaining -= len(chunk)
			if remaining > 0 {
				if err = w.checkpoint(ctx, item, chunk, success, failure); err != nil {
					return 0, 0, err
				}
			}
			if len(result.invalid) > 0 {
				n, changed, err := w.removeInvalid(ctx, ids, result.invalid)
				if err != nil {
					return 0, 0, err
				}
				if changed > 0 {
					amount := int64(n)
					telemetry.Record(ctx, w.registry.Redis, w.registry.Demo, w.group, admin.AdminTelemetryEvent{EventKey: "notification.tokens.removed", Domain: "notifications", ActorUserID: "system", Amount: &amount, Tags: map[string]string{"users": strconv.Itoa(changed)}})
				}
			}
			if sendErr != nil {
				break
			}
		}
	}
	return success, failure, failed
}

const outboxRule = "notification-outbox"

type pushPolicy struct {
	batch, workers, retries, start, end int
	lease, backoff                      time.Duration
}

func outboxInt(key string, fallback int) int {
	n, err := strconv.Atoi(os.Getenv("NOTIFICATIONS_OUTBOX_" + key))
	if err != nil {
		return fallback
	}
	return n
}

func (w outboxWorker) policy(ctx context.Context) (pushPolicy, error) {
	get, err := pushSettings(ctx, w.routing.Parameters, w.registry.DB, w.group)
	if err != nil {
		return pushPolicy{}, err
	}
	hour := func(name string, fallback int) int {
		n := outboxInt("DELIVERY_WINDOW_"+name+"_HOUR", fallback)
		if n < 0 || n > 24 {
			return fallback
		}
		return n
	}
	return pushPolicy{
		batch:   min(500, max(1, outboxInt("BATCH_SIZE", 50))),
		workers: get("maxWorkers", "MAX_WORKERS", 1, 1, 64),
		retries: get("maxRetries", "MAX_RETRIES", max(1, outboxInt("MAX_RETRIES", 5)), 0, 20),
		start:   get("firebaseWindowStartHour", "FIREBASE_WINDOW_START_HOUR", hour("START", 0), 0, 23),
		end:     get("firebaseWindowEndHour", "FIREBASE_WINDOW_END_HOUR", hour("END", 24), 0, 24),
		lease:   time.Duration(max(1000, outboxInt("LEASE_MS", 300000))) * time.Millisecond,
		backoff: time.Duration(get("initialBackoffSeconds", "INITIAL_BACKOFF_SECONDS", outboxInt("RETRY_BASE_MS", 60000)/1000, 1, 86400)) * time.Second,
	}, nil
}

func (p pushPolicy) inside(now time.Time) bool {
	h := now.Hour()
	if p.start < p.end {
		return h >= p.start && h < p.end
	}
	return h >= p.start || h < p.end
}

func (p pushPolicy) opening(now time.Time) time.Time {
	y, m, d := now.Date()
	// The policy specifies a local clock hour. Choose the calendar date
	// before resolving the time through a daylight saving transition.
	wall := time.Date(y, m, d, p.start, 0, 0, 0, time.UTC)
	next := util.ResolveLocalTime(wall, now.Location(), nil)
	if !next.After(now) {
		next = util.ResolveLocalTime(wall.AddDate(0, 0, 1), now.Location(), nil)
	}
	return next
}

func (w outboxWorker) process(ctx context.Context, item *pushItem, p pushPolicy) error {
	success, failure, err := w.deliver(ctx, item)
	now := time.Now()
	stamp := util.ISO(now)
	fields := bson.M{"updatedDate": stamp, "pendingCounterTracked": false}
	unset := bson.M{"lockedUntil": ""}
	if err == nil {
		fields["status"], fields["sentDate"] = "sent", stamp
		fields["tokenSuccessCount"], fields["tokenFailureCount"] = success, failure
		unset["completedPushHashes"], unset["lastError"] = "", ""
	} else {
		attempt := 1
		if item.RetryCount != nil {
			attempt += max(0, int(*item.RetryCount))
		}
		fields["retryCount"], fields["lastError"] = attempt, "Push delivery failed."
		fields["status"], fields["nextRetryAt"] = "failed", nil
		if attempt < p.retries {
			fields["pendingCounterTracked"] = item.PendingCounterTracked != nil && *item.PendingCounterTracked
			fields["status"], fields["nextRetryAt"] = "pending", util.ISO(now.Add(p.backoff<<min(attempt-1, 8)))
		}
	}
	_, err = w.queue().UpdateOne(ctx, pushLease(item), bson.M{"$set": fields, "$unset": unset})
	return err
}

func (w outboxWorker) pending() bson.M { return bson.M{"baseGroupId": w.group, "status": "pending"} }
func dueBefore(key, stamp string) bson.A {
	return bson.A{bson.M{key: nil}, bson.M{key: bson.M{"$lte": stamp}}}
}

func (w outboxWorker) sendDue(ctx context.Context, filter bson.M, p pushPolicy, now time.Time) (int, error) {
	if !p.inside(now) {
		filter["firebaseDeliveryRequested"] = false
	} else if !w.enabled() {
		filter["firebaseDeliveryRequested"] = bson.M{"$ne": nil}
	}
	stamp := util.ISO(now)
	filter["$and"] = bson.A{bson.M{"$or": dueBefore("lockedUntil", stamp)}}
	candidates, err := store.Find[pushItem](ctx, w.queue(), filter, options.Find().SetSort(bson.D{{Key: "createdDate", Value: 1}}).SetLimit(int64(p.batch)).SetProjection(bson.M{"_id": 1}))
	if err != nil {
		return 0, err
	}
	var wg sync.WaitGroup
	slots := make(chan struct{}, p.workers)
	failures := make(chan error, len(candidates))
	count := 0
	for _, candidate := range candidates {
		if candidate.ID == "" {
			continue
		}
		slots <- struct{}{}
		filter["_id"] = candidate.ID
		update := bson.M{"$set": bson.M{"status": "running", "startedDate": stamp, "updatedDate": stamp, "lockedUntil": util.ISO(time.Now().Add(p.lease))}}
		item, claimErr := store.One[pushItem](w.queue().FindOneAndUpdate(ctx, filter, update, options.FindOneAndUpdate().SetReturnDocument(options.After)))
		if claimErr != nil {
			<-slots
			err = claimErr
			break
		}
		if item == nil {
			<-slots
			continue
		}
		count++
		wg.Go(func() {
			defer func() { <-slots }()
			if failure := w.process(ctx, item, p); failure != nil {
				failures <- failure
			}
		})
	}
	wg.Wait()
	close(failures)
	if err == nil {
		err = <-failures
	}
	return count, err
}

func (w outboxWorker) tick(ctx context.Context, job JobRule) (time.Time, error) {
	var none time.Time
	now := time.Now()
	w.outbox().refreshPending(ctx, util.ISO(now))
	rule, err := job.Find(ctx)
	if err != nil || rule == nil || rule.Enabled == nil || !*rule.Enabled {
		return none, err
	}
	// A rule state change wakes all groups. Do not fetch settings or scan due dates for empty groups.
	err = w.queue().FindOne(ctx, w.pending(), options.FindOne().SetProjection(bson.M{"_id": 1})).Err()
	if errors.Is(err, mongo.ErrNoDocuments) {
		return none, nil
	}
	if err != nil {
		return none, err
	}
	policy, err := w.policy(ctx)
	if err != nil {
		return none, err
	}
	due := w.pending()
	due["$or"] = dueBefore("nextRetryAt", util.ISO(now))
	err = w.queue().FindOne(ctx, due, options.FindOne().SetProjection(bson.M{"_id": 1})).Err()
	if err != nil && !errors.Is(err, mongo.ErrNoDocuments) {
		return none, err
	}
	if err == nil {
		run, err := job.Begin(ctx, ScheduledJob, "Scheduled notification outbox delivery started.", outboxRule, now)
		if err != nil {
			return none, err
		}
		if run != nil {
			count, err := w.sendDue(ctx, due, policy, now)
			if count > 0 {
				w.outbox().refreshPending(ctx, util.ISO(time.Now()))
			}
			if err != nil {
				_, _ = run.Finish(ctx, 0, "failed", "Notification outbox delivery failed.")
				return none, err
			}
			if _, err = run.Finish(ctx, count, "completed", "Processed pending notification outbox delivery decisions."); err != nil {
				return none, err
			}
		}
	}
	return w.next(ctx, policy, time.Now())
}

func (w outboxWorker) next(ctx context.Context, p pushPolicy, now time.Time) (time.Time, error) {
	var earliest time.Time
	date := func(key string) bson.M {
		return bson.M{"$convert": bson.M{"input": "$" + key, "to": "date", "onNull": bson.DateTime(0), "onError": bson.DateTime(0)}}
	}
	for _, push := range []bool{false, true} {
		filter := w.pending()
		filter["firebaseDeliveryRequested"] = push
		if push && w.enabled() {
			filter["firebaseDeliveryRequested"] = bson.M{"$ne": false}
		}
		pipeline := mongo.Pipeline{
			bson.D{{Key: "$match", Value: filter}},
			bson.D{{Key: "$project", Value: bson.M{"due": bson.M{"$max": bson.A{date("nextRetryAt"), date("lockedUntil")}}}}},
			bson.D{{Key: "$sort", Value: bson.M{"due": 1}}},
			bson.D{{Key: "$limit", Value: 1}},
		}
		cur, err := w.queue().Aggregate(ctx, pipeline)
		if err != nil {
			return earliest, err
		}
		var rows []struct{ Due time.Time }
		if err = cur.All(ctx, &rows); err != nil {
			return earliest, err
		}
		if len(rows) == 0 {
			continue
		}
		at := rows[0].Due
		if minTime := now.Add(5 * time.Second); at.Before(minTime) {
			at = minTime
		}
		if push && !p.inside(now) {
			if opening := p.opening(now); at.Before(opening) {
				at = opening
			}
		}
		if earliest.IsZero() || at.Before(earliest) {
			earliest = at
		}
	}
	return earliest, nil
}

func StartOutboxWorkers(db bootstrap.Databases, registries []*NotificationRuleRegistry, firebase *platform.DeploymentFirebaseRuntime, enabled func() bool, connected func(bool, string, string) bool, cleanup func(context.Context, *mongo.Database, []string, map[string]bool) (int, int, error), routing Routing) {
	for _, reg := range registries {
		w := newOutboxWorker(reg, firebase, enabled, connected, cleanup, routing)
		db.Changes[reg.DB].Watch(mongoconfig.Subscription{Name: outboxRule, Collections: []string{document.NotificationOutboxItemCollection, document.NotificationRuleConfigCollection},
			Fields: []string{"status", "nextRetryAt", "lockedUntil", "firebaseDeliveryRequested", "enabled", "timing", "scheduleSlots", "parameters"},
			Run:    w.runGroups,
		})
	}
}

func newOutboxWorker(reg *NotificationRuleRegistry, firebase *platform.DeploymentFirebaseRuntime, enabled func() bool, connected func(bool, string, string) bool, cleanup func(context.Context, *mongo.Database, []string, map[string]bool) (int, int, error), routing Routing) outboxWorker {
	return outboxWorker{registry: reg, messaging: func(ctx context.Context, demo bool) (pushClient, error) {
		return firebase.Messaging(ctx, demo)
	}, enabled: enabled, connected: connected, routing: routing, huawei: newHuawei(reg.Demo), chunk: min(500, max(1, outboxInt("FIREBASE_CHUNK_SIZE", 500))),
		removeInvalid: func(ctx context.Context, ids []string, bad map[string]bool) (int, int, error) {
			if routing.InboxAccounts != nil {
				result, err := routing.InboxAccounts(reg.Demo).RemoveInvalidPushTokens(ctx, ids, bad)
				if err != nil {
					return 0, 0, err
				}
				return int(result.RemovedTokens), int(result.ChangedUsers), nil
			}
			return cleanup(ctx, reg.DB, ids, bad)
		}}
}

func (w outboxWorker) runGroups(ctx context.Context) (time.Time, error) {
	jobs, err := w.registry.ConfiguredGroups(ctx, outboxRule)
	if err != nil {
		return time.Time{}, err
	}
	return runOutboxGroups(jobs, func(job JobRule) (time.Time, error) {
		worker := w
		worker.group = job.Group
		return worker.tick(ctx, job)
	})
}

func runOutboxGroups(jobs []JobRule, tick func(JobRule) (time.Time, error)) (time.Time, error) {
	var earliest time.Time
	for _, job := range jobs {
		next, err := tick(job)
		if err != nil {
			return earliest, err
		}
		if !next.IsZero() && (earliest.IsZero() || next.Before(earliest)) {
			earliest = next
		}
	}
	return earliest, nil
}
