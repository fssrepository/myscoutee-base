package service

import (
	"cmp"
	"context"
	"slices"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"time"

	"go.mongodb.org/mongo-driver/v2/bson"
	"go.mongodb.org/mongo-driver/v2/mongo"
	"go.mongodb.org/mongo-driver/v2/mongo/options"

	mongoconfig "github.com/fssrepository/myscoutee-base/server/go/common/config/mongo"
	store "github.com/fssrepository/myscoutee-base/server/go/common/mongo"
	"github.com/fssrepository/myscoutee-base/server/go/common/redis"
	"github.com/fssrepository/myscoutee-base/server/go/common/util"
	"github.com/fssrepository/myscoutee-base/server/go/domain/administration/api"
	telemetry "github.com/fssrepository/myscoutee-base/server/go/domain/administration/service"
	"github.com/fssrepository/myscoutee-base/server/go/domain/notifications/document"
)

// Each group has an independent pending count, including the default group.
func AdjustPendingCount(ctx context.Context, db *mongo.Database, group *string, rule string, delta int, unit string) error {
	if rule == "" || delta == 0 {
		return nil
	}
	if unit == "" {
		unit = "records"
	}
	current := bson.M{"$ifNull": bson.A{"$runState.pendingCount", 0}}
	count := bson.M{"$max": bson.A{0, bson.M{"$add": bson.A{current, delta}}}}
	_, err := db.Collection("notificationRuleConfigs").UpdateOne(ctx, bson.M{"baseGroupId": group, "ruleKey": rule}, mongo.Pipeline{
		bson.D{{Key: "$set", Value: bson.M{"runState": bson.M{"$ifNull": bson.A{"$runState", bson.M{}}}}}},
		bson.D{{Key: "$set", Value: bson.M{"runState.pendingCount": count, "runState.pendingCountUnit": unit, "runState.pendingCountUpdatedAtIso": util.ISO(time.Now())}}},
	})
	return err
}

func (o Outbox) refreshPending(ctx context.Context, now string) {
	var group *string
	if o.Group != "" {
		group = &o.Group
	}
	count, err := o.DB.Collection("notificationOutbox").CountDocuments(ctx, bson.M{"baseGroupId": group, "status": bson.M{"$in": bson.A{"pending", "running"}}})
	if err != nil {
		return
	}
	const unit = "admin.jobs.rule.notification.outbox"
	count = min(count, 2147483647)
	filter := bson.M{"baseGroupId": group, "ruleKey": "notification-outbox", "$or": bson.A{bson.M{"runState.pendingCount": bson.M{"$ne": count}}, bson.M{"runState.pendingCountUnit": bson.M{"$ne": unit}}}}
	// Failure to refresh the metric does not invalidate a durable outbox receipt.
	_, _ = o.DB.Collection("notificationRuleConfigs").UpdateOne(ctx, filter, bson.M{"$set": bson.M{"runState.pendingCount": count, "runState.pendingCountUnit": unit, "runState.pendingCountUpdatedAtIso": now}})
}

// One registry per physical database. The stream may rule out a poll; the
// authoritative document and atomic claim decide whether a worker can run.
type NotificationRuleRegistry struct {
	DB               *mongo.Database
	Redis            redis.Client
	Demo, ClearRetry bool
	AdminNotificationSessions
	generation atomic.Uint64
	edits      sync.Mutex
	mu         sync.Mutex
	revision   uint64
	snapshot   []document.NotificationRuleConfig
}

func (r *NotificationRuleRegistry) Watch(changes *mongoconfig.Changes) {
	changes.Watch(r.scheduleSubscription())
}

func (r *NotificationRuleRegistry) scheduleSubscription() mongoconfig.Subscription {
	invalidate := func() { r.generation.Add(1) }
	return mongoconfig.Subscription{Name: "job-schedules", Collections: []string{document.NotificationRuleConfigCollection},
		Fields:       []string{"baseGroupId", "ruleKey", "enabled", "triggerKind", "timing", "scheduleSlots", "runState.scheduleStartsAtIso", "runState.lastRunAtIso"},
		BeforeWakeup: invalidate, Disconnect: invalidate,
		Run: func(ctx context.Context) (time.Time, error) { _, err := r.schedules(ctx); return time.Time{}, err }}
}

func (r *NotificationRuleRegistry) collection() *mongo.Collection {
	return r.DB.Collection(document.NotificationRuleConfigCollection)
}

// Rules includes disabled and non-scheduled rules, unlike the worker snapshot.
func (r *NotificationRuleRegistry) Rules(ctx context.Context, group *string) ([]document.NotificationRuleConfig, error) {
	rules, err := store.Find[document.NotificationRuleConfig](ctx, r.collection(), bson.M{"baseGroupId": group})
	if err != nil {
		return nil, err
	}
	rules = slices.DeleteFunc(rules, func(rule document.NotificationRuleConfig) bool {
		return strings.TrimSpace(rule.RuleKey) == ""
	})
	priority := func(value *int32) int32 {
		if value == nil {
			return 1000
		}
		return *value
	}
	slices.SortStableFunc(rules, func(a, b document.NotificationRuleConfig) int {
		if order := cmp.Compare(priority(a.Priority), priority(b.Priority)); order != 0 {
			return order
		}
		return strings.Compare(strings.TrimSpace(a.RuleKey), strings.TrimSpace(b.RuleKey))
	})
	return rules, nil
}

// SaveRules returns false for an unknown rule in this group. As in Java,
// earlier entries in a partially accepted batch are already persisted.
func (r *NotificationRuleRegistry) SaveRules(ctx context.Context, group *string, incoming []document.NotificationRuleConfig, actor string, manageable func(string) bool) (bool, error) {
	if len(incoming) == 0 {
		return true, nil
	}
	r.edits.Lock()
	defer r.edits.Unlock()
	current, err := r.Rules(ctx, group)
	if err != nil {
		return false, err
	}
	byKey := make(map[string]*document.NotificationRuleConfig, len(current))
	for i := range current {
		byKey[strings.TrimSpace(current[i].RuleKey)] = &current[i]
	}
	now := util.ISO(time.Now())
	for i := range incoming {
		src := &incoming[i]
		key := strings.TrimSpace(src.RuleKey)
		if key == "" {
			continue
		}
		existing := byKey[key]
		if existing == nil {
			return false, nil
		}
		fields := editableFields(existing, src, manageable != nil && manageable(key))
		if existing.RunState != nil && existing.RunState.ScheduleStartsAtISO != nil && existing.Enabled != nil && !*existing.Enabled && fields["enabled"] == true {
			fields["runState.scheduleStartsAtIso"] = now
		}
		fields["updatedDate"], fields["updatedUser"] = now, util.FirstNonBlank(actor, "notification-registry")
		filter := bson.M{"baseGroupId": group, "ruleKey": key}
		saved, err := store.One[document.NotificationRuleConfig](r.collection().FindOneAndUpdate(ctx, filter,
			bson.M{"$set": fields}, options.FindOneAndUpdate().SetReturnDocument(options.After)))
		r.generation.Add(1)
		if err != nil || saved == nil {
			return false, err
		}
		byKey[key] = saved
	}
	_, err = r.schedules(ctx)
	return true, err
}

func (r *NotificationRuleRegistry) schedules(ctx context.Context) ([]document.NotificationRuleConfig, error) {
	return r.scheduleSnapshot(func() ([]document.NotificationRuleConfig, error) {
		return store.Find[document.NotificationRuleConfig](ctx, r.collection(), bson.M{}, options.Find().SetProjection(bson.M{"ruleKey": 1, "baseGroupId": 1, "triggerKind": 1, "enabled": 1, "timing": 1, "scheduleSlots": 1, "runState.scheduleStartsAtIso": 1, "runState.lastRunAtIso": 1}))
	})
}

func (r *NotificationRuleRegistry) scheduleSnapshot(load func() ([]document.NotificationRuleConfig, error)) ([]document.NotificationRuleConfig, error) {
	r.mu.Lock()
	defer r.mu.Unlock()
	for {
		rev := r.generation.Load()
		if r.snapshot != nil && r.revision == rev {
			return r.snapshot, nil
		}
		items, err := load()
		if err != nil {
			return nil, err
		}
		if rev != r.generation.Load() {
			continue
		}
		if items == nil {
			items = []document.NotificationRuleConfig{}
		}
		r.revision, r.snapshot = rev, items
		return items, nil
	}
}

type JobRule struct {
	Registry *NotificationRuleRegistry
	Group    *string
	Key      string
}

func (r *NotificationRuleRegistry) ConfiguredGroups(ctx context.Context, key string) ([]JobRule, error) {
	items, err := r.schedules(ctx)
	if err != nil {
		return nil, err
	}
	var rules []JobRule
	seen := map[string]bool{}
	for _, item := range items {
		if item.RuleKey != key {
			continue
		}
		id := ""
		if item.BaseGroupID != nil {
			id = "group:" + *item.BaseGroupID
		}
		if !seen[id] {
			rules = append(rules, JobRule{r, item.BaseGroupID, key})
			seen[id] = true
		}
	}
	return rules, nil
}

func (j JobRule) filter() bson.M { return bson.M{"baseGroupId": j.Group, "ruleKey": j.Key} }
func (j JobRule) Find(ctx context.Context) (*document.NotificationRuleConfig, error) {
	return store.One[document.NotificationRuleConfig](j.Registry.collection().FindOne(ctx, j.filter()))
}

func (j JobRule) update(ctx context.Context, filter bson.M, update any) (*document.NotificationRuleConfig, error) {
	rule, err := store.One[document.NotificationRuleConfig](j.Registry.collection().FindOneAndUpdate(ctx, filter, update, options.FindOneAndUpdate().SetReturnDocument(options.After)))
	if rule != nil {
		j.Registry.Broadcast(rule)
	}
	return rule, err
}

type JobAdmission int

const (
	ScheduledJob JobAdmission = iota
	QueuedJob
	ManualJob
)

type JobRun struct {
	JobRule
	Actor   string
	Started time.Time
	Config  *document.NotificationRuleConfig
}

func sameGroup(a, b *string) bool { return a == nil && b == nil || a != nil && b != nil && *a == *b }
func (j JobRule) Due(ctx context.Context, now time.Time) (bool, error) {
	items, err := j.Registry.schedules(ctx)
	if err != nil {
		return false, err
	}
	for i := range items {
		if items[i].RuleKey == j.Key && sameGroup(items[i].BaseGroupID, j.Group) {
			return IsScheduledRuleDue(&items[i], now), nil
		}
	}
	return false, nil
}

func (j JobRule) Begin(ctx context.Context, mode JobAdmission, detail, actor string, started time.Time) (*JobRun, error) {
	if started.IsZero() {
		started = time.Now()
	}
	if mode == ScheduledJob {
		if due, err := j.Due(ctx, started); err != nil || !due {
			return nil, err
		}
	}
	filter := j.filter()
	if mode != ManualJob {
		current, err := j.Find(ctx)
		if err != nil || current == nil || current.Enabled == nil || !*current.Enabled || mode == ScheduledJob && !IsScheduledRuleDue(current, started) {
			return nil, err
		}
		filter["enabled"] = true
		if last := lastRun(current); last != "" {
			filter["runState.lastRunAtIso"] = last
		} else {
			filter["runState.lastRunAtIso"] = bson.M{"$in": bson.A{nil, ""}}
		}
	}
	now := time.Now()
	filter["$or"] = bson.A{bson.M{"runState.currentStatus": bson.M{"$ne": "running"}}, bson.M{"runState.startedAtIso": nil}, bson.M{"runState.startedAtIso": bson.M{"$lte": util.ISO(now.Add(-2 * time.Hour))}}}
	actor = util.FirstNonBlank(actor, "notification-registry")
	update := bson.M{"$set": bson.M{"runState.currentStatus": "running", "runState.progressPercent": 0,
		"runState.progressDetail": util.FirstNonBlank(detail, "Starting scheduled process."), "runState.startedAtIso": util.ISO(started),
		"runState.finishedAtIso": "", "runState.durationMillis": int64(0), "updatedDate": util.ISO(now), "updatedUser": actor}}
	if j.Registry.ClearRetry {
		update["$unset"] = bson.M{"runState.lastRetryAttempt": ""}
	}
	saved, err := j.update(ctx, filter, update)
	if err != nil || saved == nil {
		return nil, err
	}
	run := &JobRun{j, actor, started, saved}
	run.record(ctx, "started", nil)
	return run, nil
}

func (r *JobRun) trigger() string {
	if r.Config.ManualRunEnabled != nil && *r.Config.ManualRunEnabled && r.Actor != "scheduler" {
		return "manual"
	}
	return "scheduled"
}

func (r *JobRun) record(ctx context.Context, event string, tags map[string]string) {
	if r.Key == "admin-telemetry" && (event == "started" || event == "completed") {
		return
	}
	if tags == nil {
		tags = map[string]string{}
	}
	tags["trigger"] = r.trigger()
	telemetry.Record(ctx, r.Registry.Redis, r.Registry.Demo, r.Group, api.AdminTelemetryEvent{EventKey: "jobs.run." + event, Domain: "jobs", EntityID: r.Key, ActorUserID: r.Actor, Tags: tags})
}

func (r *JobRun) owner() bson.M {
	filter := r.filter()
	filter["runState.startedAtIso"] = util.ISO(r.Started)
	filter["runState.currentStatus"] = "running"
	return filter
}

func (r *JobRun) Progress(ctx context.Context, percent int, detail string) error {
	_, err := r.update(ctx, r.owner(), bson.M{"$set": bson.M{"runState.progressPercent": min(99, max(0, percent)), "runState.progressDetail": util.FirstNonBlank(detail, "Scheduled process is running."), "updatedDate": util.ISO(time.Now()), "updatedUser": r.Actor}})
	return err
}

func (r *JobRun) ClaimPending(ctx context.Context) (int, error) {
	stamp := util.ISO(r.Started)
	same := bson.M{"$eq": bson.A{"$runState.pendingClaimStartedAtIso", stamp}}
	old := bson.M{"$ifNull": bson.A{"$runState.pendingClaimedCount", 0}}
	pending := bson.M{"$ifNull": bson.A{"$runState.pendingCount", 0}}
	fields := bson.M{"runState.pendingClaimedCount": bson.M{"$cond": bson.A{same, old, bson.M{"$add": bson.A{pending, old}}}},
		"runState.pendingCount":             bson.M{"$cond": bson.A{same, pending, 0}},
		"runState.pendingClaimStartedAtIso": stamp, "runState.pendingCountUpdatedAtIso": util.ISO(time.Now())}
	saved, err := r.update(ctx, r.owner(), mongo.Pipeline{bson.D{{Key: "$set", Value: fields}}})
	if err != nil || saved == nil || saved.RunState == nil {
		return 0, err
	}
	return max(0, scheduleNumber(saved.RunState.PendingClaimedCount, 0)), nil
}

func (r *JobRun) RestorePending(ctx context.Context, unit string) error {
	filter := r.owner()
	filter["runState.pendingClaimStartedAtIso"] = util.ISO(r.Started)
	fields := bson.M{"runState.pendingCount": bson.M{"$add": bson.A{bson.M{"$ifNull": bson.A{"$runState.pendingCount", 0}}, bson.M{"$ifNull": bson.A{"$runState.pendingClaimedCount", 0}}}},
		"runState.pendingClaimedCount": 0, "runState.pendingCountUnit": util.FirstNonBlank(unit, "records"), "runState.pendingCountUpdatedAtIso": util.ISO(time.Now())}
	_, err := r.Registry.collection().UpdateOne(ctx, filter, mongo.Pipeline{bson.D{{Key: "$set", Value: fields}}})
	return err
}

func (r *JobRun) Finish(ctx context.Context, count int, status, detail string) (*document.NotificationRuleConfig, error) {
	now := time.Now()
	finished, started := util.ISO(now), util.ISO(r.Started)
	elapsed := max(int64(0), now.UnixMilli()-r.Started.UnixMilli())
	count = max(0, count)
	detail = strings.TrimSpace(detail)
	status = util.FirstNonBlank(status, "completed")
	fields := bson.M{"runState.currentStatus": status, "runState.progressPercent": 100, "runState.progressDetail": detail,
		"runState.finishedAtIso": finished, "runState.durationMillis": elapsed, "runState.lastRunAtIso": finished,
		"runState.lastRunCount": count, "runState.lastRunStatus": status, "runState.lastRunDetail": detail, "runState.lastRunUser": r.Actor, "updatedDate": finished, "updatedUser": r.Actor}
	if status == "completed" {
		fields["runState.pendingClaimedCount"] = 0
	}
	entry := bson.M{"id": util.UUID(), "trigger": r.trigger(), "runnerUser": r.Actor, "startedAtIso": started, "finishedAtIso": finished, "durationMillis": elapsed, "processedCount": count, "status": status, "detail": detail}
	update := bson.M{"$set": fields, "$push": bson.M{"runHistory": bson.M{"$each": bson.A{entry}, "$position": 0, "$slice": 12}}}
	saved, err := r.update(ctx, r.owner(), update)
	if err != nil {
		return nil, err
	}
	if saved == nil {
		current, err := r.Find(ctx)
		if current != nil && current.RunState != nil && current.RunState.StartedAtISO == started && current.RunState.CurrentStatus == status {
			return current, nil
		}
		return nil, err
	}
	r.Registry.generation.Add(1)
	terminal := strings.ToLower(status)
	if terminal != "skipped" && terminal != "failed" {
		terminal = "completed"
	}
	r.record(ctx, terminal, map[string]string{"status": terminal, "processedCount": strconv.Itoa(count), "durationMillis": strconv.FormatInt(elapsed, 10)})
	return saved, nil
}
