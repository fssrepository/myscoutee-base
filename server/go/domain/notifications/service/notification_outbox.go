package service

import (
	"cmp"
	"context"
	"crypto/sha256"
	"encoding/hex"
	"maps"
	"net/url"
	"os"
	"regexp"
	"slices"
	"strconv"
	"strings"
	"time"

	"go.mongodb.org/mongo-driver/v2/bson"
	"go.mongodb.org/mongo-driver/v2/mongo"
	"go.mongodb.org/mongo-driver/v2/mongo/options"

	store "github.com/fssrepository/myscoutee-base/server/go/common/mongo"
	"github.com/fssrepository/myscoutee-base/server/go/common/util"
	accounts "github.com/fssrepository/myscoutee-base/server/go/domain/accounts/api"
	accountrepo "github.com/fssrepository/myscoutee-base/server/go/domain/accounts/repository"
	integration "github.com/fssrepository/myscoutee-base/server/go/domain/integrations/api"
	integrations "github.com/fssrepository/myscoutee-base/server/go/domain/integrations/service"
	"github.com/fssrepository/myscoutee-base/server/go/domain/notifications/api"
	"github.com/fssrepository/myscoutee-base/server/go/domain/notifications/document"
	"github.com/fssrepository/myscoutee-base/server/go/domain/notifications/repository"
	platformapi "github.com/fssrepository/myscoutee-base/server/go/domain/platform/api"
	platform "github.com/fssrepository/myscoutee-base/server/go/domain/platform/service"
)

func digest(text string) string {
	b := sha256.Sum256([]byte(strings.TrimSpace(text)))
	return hex.EncodeToString(b[:])
}

type Workspace struct{ BaseID, Name string }
type Routing struct {
	InboxAccounts func(bool) accounts.DeliveryAccounts
	Workspaces    func(context.Context, *mongo.Database, []string) (map[string]Workspace, error)
	Parameters    OutboxParameters
}

type OutboxParameters func(context.Context, *mongo.Database, *string) (bson.M, error)

type Outbox struct {
	Routing        Routing
	DB             *mongo.Database
	Firebase, Demo bool
	Group          string
}

var _ api.NotificationDelivery = Outbox{}
var notificationKey = regexp.MustCompile("[^a-z0-9]+")
var huaweiClient = regexp.MustCompile("^[0-9]+$")

func (o Outbox) Enqueue(ctx context.Context, i api.NotificationIntent) (*api.Receipt, error) {
	return o.byGroup(ctx, nil, i)
}

func (o Outbox) EnqueueOnce(ctx context.Context, op string, i api.NotificationIntent) (*api.Receipt, error) {
	return o.byGroup(ctx, &op, i)
}

// Resolve the workspace before mapping a profile to its parent account.
func (o Outbox) byGroup(ctx context.Context, operation *string, i api.NotificationIntent) (*api.Receipt, error) {
	if strings.TrimSpace(i.Type) == "" {
		return nil, nil
	}
	ids := util.DistinctIDs(i.RecipientUserIDs)
	sender := util.FirstNonBlank(i.Payload["senderUserId"], i.Payload["actorUserId"], i.CreatedUser)
	profiles, recipientsForSender, err := o.deliveryProfiles(ctx, ids, sender)
	if err != nil || len(ids) > 0 && len(recipientsForSender) == 0 {
		return nil, err
	}
	ids = recipientsForSender
	var spaces map[string]Workspace
	if o.Routing.Workspaces != nil {
		var keys []string
		for _, id := range ids {
			if key := profiles[id].WorkspaceGroupID; key != "" {
				keys = append(keys, key)
			}
		}
		if len(keys) > 0 {
			spaces, err = o.Routing.Workspaces(ctx, o.DB, util.DistinctIDs(keys))
			if err != nil {
				return nil, err
			}
		}
	}
	var groups []string
	recipients := map[string][]string{}
	for _, id := range ids {
		group := o.Group
		if o.Routing.Workspaces != nil {
			key := profiles[id].WorkspaceGroupID
			group = spaces[key].BaseID
		}
		if _, ok := recipients[group]; !ok {
			groups = append(groups, group)
		}
		recipients[group] = append(recipients[group], id)
	}
	if len(groups) == 0 {
		groups = append(groups, o.Group)
	}
	var first *api.Receipt
	for _, group := range groups {
		scoped := o
		scoped.Group = group
		key := ""
		if operation != nil {
			op := *operation
			if group != "" {
				op = group + ":" + op
			}
			key = "operation:" + digest(op)
		}
		saved, err := scoped.enqueue(ctx, key, i, recipients[group], profiles, spaces)
		if err != nil {
			return nil, err
		}
		if first == nil {
			first = saved
		}
	}
	return first, nil
}

func pushSettings(ctx context.Context, load OutboxParameters, db *mongo.Database, group *string) (func(string, string, int, int, int) int, error) {
	var parameters bson.M
	if load != nil {
		var err error
		parameters, err = load(ctx, db, group)
		if err != nil {
			return nil, err
		}
	}
	return func(key, env string, fallback, low, high int) int {
		fallback = min(high, max(low, fallback))
		if load == nil {
			return notificationParam(env, fallback, low, high)
		}
		var n int
		switch v := parameters[key].(type) {
		case int32:
			n = int(v)
		case int64:
			n = int(v)
		case float64:
			n = int(v)
		default:
			return fallback
		}
		if n < low || n > high {
			return fallback
		}
		return n
	}, nil
}

// Read the sender with the destinations so queuing and delivery enforce the same block lists.
func (o Outbox) deliveryProfiles(ctx context.Context, ids []string, sender string) (map[string]accounts.Recipient, []string, error) {
	lookup := ids
	if sender != "" && len(ids) > 0 && !slices.Contains(ids, sender) {
		lookup = append(slices.Clone(ids), sender)
	}
	profiles, err := o.recipients(ctx, lookup)
	if err != nil {
		return nil, nil, err
	}
	if sender != "" {
		ids = slices.DeleteFunc(ids, func(id string) bool {
			return slices.Contains(profiles[id].BlockedUserIDs, sender) || slices.Contains(profiles[sender].BlockedUserIDs, id)
		})
	}
	return profiles, ids, nil
}

func (o Outbox) recipients(ctx context.Context, ids []string) (map[string]accounts.Recipient, error) {
	var source accounts.RecipientSource = accountrepo.NotificationProfiles{DB: o.DB}
	if o.Routing.InboxAccounts != nil {
		source = o.Routing.InboxAccounts(o.Demo)
	}
	rows, err := source.Recipients(ctx, ids)
	if err != nil {
		return nil, err
	}
	profiles := make(map[string]accounts.Recipient, len(rows))
	for _, r := range rows {
		profiles[r.UserID] = r
	}
	return profiles, nil
}

func deliveryDevices(u accounts.Recipient, firebase, huawei bool) bson.M {
	devices := bson.M{}
	eachAddress(u, func(id, address string) {
		isHuawei := strings.HasPrefix(address, "hms:")
		if id != "" && ((isHuawei && huawei) || (!isHuawei && firebase)) {
			devices[id] = digest(address)
		}
	})
	return devices
}

func eachAddress(u accounts.Recipient, visit func(string, string)) {
	if !u.HasDeliveryLocation {
		return
	}
	for _, d := range u.Devices {
		if d.Enabled && d.Token != "" {
			visit(d.DeviceID, d.Token)
		}
	}
}

func (o Outbox) branding(ctx context.Context, p map[string]string) (platformapi.ResolvedDeploymentBranding, error) {
	// An empty saved logo is intentional. Only a missing field requires a lookup.
	if raw := util.FirstNonBlank(p["productBrandingRevision"], p["product_branding_revision"]); raw != "" {
		revision, err := strconv.ParseInt(raw, 10, 64)
		name, hasName := p["productName"]
		legacyName, hasLegacyName := p["product_name"]
		logo, hasLogo := p["productLogoUrl"]
		legacyLogo, hasLegacyLogo := p["product_logo_url"]
		if err == nil && revision >= 0 && (hasName || hasLegacyName) && (hasLogo || hasLegacyLogo) {
			return platformapi.ResolvedDeploymentBranding{
				ProductName: util.FirstNonBlank(name, legacyName),
				LogoURL:     util.FirstNonBlank(logo, legacyLogo),
				Revision:    revision,
			}, nil
		}
	}
	return platform.Branding(ctx, o.DB)
}

func (o Outbox) payload(ctx context.Context, i api.NotificationIntent) (map[string]string, error) {
	b, err := o.branding(ctx, i.Payload)
	if err != nil {
		return nil, err
	}
	p := map[string]string{}
	for k, v := range i.Payload {
		if key := strings.TrimSpace(k); key != "" {
			p[key] = strings.TrimSpace(v)
		}
	}
	prefix := "notification.kind." + strings.Trim(notificationKey.ReplaceAllString(strings.ToLower(i.Type), "-"), "-") + "."
	for _, key := range []string{"title", "message"} {
		k := "notification_" + key + "_key"
		if _, ok := p[k]; !ok {
			p[k] = prefix + key
		}
	}
	icon := func(v string) string {
		switch strings.ToLower(strings.TrimPrefix(strings.TrimSpace(v), "/")) {
		case "", "assets/logo/heart.webp", "assets/logo/heart.png":
			return b.LogoURL
		}
		return strings.TrimSpace(v)
	}
	maps.Copy(p, map[string]string{"productName": b.ProductName, "productLogoUrl": b.LogoURL, "productBrandingRevision": strconv.FormatInt(b.Revision, 10)})
	for k, v := range map[string]string{"type": i.Type, "entityType": i.EntityType, "entityId": i.EntityID, "recipientScope": i.RecipientScope, "title": util.FirstNonBlank(i.Title, p["title"], b.ProductName), "body": util.FirstNonBlank(i.Body, p["body"]), "url": util.FirstNonBlank(i.ClickURL, p["url"], "/game"), "tag": util.FirstNonBlank(i.Tag, p["tag"], i.Type), "icon": icon(cmp.Or(i.IconURL, p["icon"])), "badge": icon(cmp.Or(i.BadgeURL, p["badge"]))} {
		if value := strings.TrimSpace(v); value != "" {
			p[k] = value
		} else {
			delete(p, k)
		}
	}
	return p, nil
}

func notificationParam(key string, defaultVal, low, high int) int {
	if n, err := strconv.Atoi(os.Getenv("MYSCOUTEE_NOTIFICATIONS_" + key)); err == nil && n >= low && n <= high {
		return n
	}
	return defaultVal
}

func (o Outbox) enqueue(ctx context.Context, operation string, i api.NotificationIntent, ids []string, profiles map[string]accounts.Recipient, spaces map[string]Workspace) (*api.Receipt, error) {
	if operation != "" && len(ids) == 0 {
		return nil, nil
	}
	payload, err := o.payload(ctx, i)
	if err != nil {
		return nil, err
	}
	var groupId *string
	if o.Group != "" {
		groupId = &o.Group
	}
	get, err := pushSettings(ctx, o.Routing.Parameters, o.DB, groupId)
	if err != nil {
		return nil, err
	}
	groups := map[string]bool{}
	var missing []string
	for idx, id := range ids {
		user := profiles[id]
		if group := user.WorkspaceGroupID; group != "" {
			groups[group] = true
		}
		if account := user.AccountUserID; account != "" {
			ids[idx] = account
			if _, ok := profiles[account]; !ok {
				missing = append(missing, account)
			}
		}
	}
	if len(groups) == 1 {
		for group := range groups {
			payload["workspaceGroupId"] = group
			if name := spaces[group].Name; name != "" {
				payload["workspaceGroupName"] = name
			}
			if u, err := url.Parse(payload["url"]); err == nil {
				q := u.Query()
				q.Set("workspaceGroupId", group)
				u.RawQuery = q.Encode()
				payload["url"] = u.String()
			}
		}
	}
	ids = util.DistinctIDs(ids)
	if len(missing) > 0 {
		users, err := o.recipients(ctx, util.DistinctIDs(missing))
		if err != nil {
			return nil, err
		}
		maps.Copy(profiles, users)
	}
	scope := cmp.Or(i.RecipientScope, "users")
	strategy := "direct"
	multicast := threshold(payload, "multicastThreshold", get("multicastThreshold", "MULTICAST_THRESHOLD", 3, 1, 1000))
	if len(ids) >= multicast {
		strategy = "multicast"
	}
	topic := payload["topicName"]
	if v, ok := strings.CutPrefix(scope, "topic:"); ok {
		topic = strings.TrimSpace(v)
	}
	stable := strings.HasPrefix(scope, "topic:") || strings.EqualFold(payload["stableTopic"], "true") || strings.HasPrefix(topic, "platform-") || strings.HasPrefix(topic, "admin-") || strings.HasPrefix(topic, "global-")
	if topic != "" && stable && (len(ids) == 0 || len(ids) >= threshold(payload, "topicThreshold", get("topicThreshold", "TOPIC_THRESHOLD", 1000, 1, 1000000))) {
		strategy = "topic"
	} else if len(ids) == 0 {
		return nil, nil
	}
	var lines []string
	for _, k := range slices.Sorted(maps.Keys(payload)) {
		lines = append(lines, k+"="+strings.TrimSpace(payload[k]))
	}
	hash := digest(strings.Join(lines, "\n"))
	instant := time.Now()
	now := util.ISO(instant)
	var existing *document.NotificationOutboxItem
	collapse := operation
	key := util.UUID()
	id := store.MongoID(bson.NewObjectID().Hex())
	if operation != "" {
		id = store.MongoID(operation)
		key = operation
	} else {
		collapse = strings.Join([]string{i.Type, cmp.Or(i.EntityType, "none"), cmp.Or(i.EntityID, "none"), scope, hash}, ":")
		if o.Group != "" {
			collapse = o.Group + ":" + collapse
		}
		window := time.Duration(get("collapseWindowSeconds", "COLLAPSE_WINDOW_SECONDS", 300, 0, 86400)) * time.Second
		old, err := repository.CollapsedSince(ctx, o.DB, collapse, []string{"pending"}, util.ISO(instant.Add(-window)))
		if err != nil {
			return nil, err
		}
		existing = old
	}
	huawei := strategy != "topic" && huaweiConfigured(o.Demo)
	snapshot := bson.M{}
	for _, recipient := range ids {
		snapshot[recipient] = deliveryDevices(profiles[recipient], o.Firebase && strategy != "topic", huawei)
	}
	row := bson.M{"syncKey": key, "notificationType": i.Type, "entityType": i.EntityType, "entityId": i.EntityID, "recipientScope": scope, "deliveryStrategy": strategy, "firebaseDeliveryRequested": o.Firebase || huawei,
		"title": payload["title"], "body": payload["body"], "clickUrl": payload["url"], "iconUrl": payload["icon"], "badgeUrl": payload["badge"], "tag": payload["tag"], "payload": payload, "payloadHash": hash, "collapseKey": collapse, "status": "pending", "pendingCounterTracked": true, "retryCount": 0, "nextRetryAt": now, "tokenSuccessCount": 0, "tokenFailureCount": 0, "createdDate": now, "createdUser": i.CreatedUser}
	if o.Group != "" {
		row["baseGroupId"] = o.Group
	}
	if strategy == "topic" {
		row["topicName"] = topic
	}
	outbox := o.DB.Collection(document.NotificationOutboxItemCollection)
	var saved *document.NotificationOutboxItem
	if existing != nil {
		set := bson.M{
			"updatedDate": now, "updatedUser": bson.M{"$literal": i.CreatedUser}, "pendingCounterTracked": true,
			"nextRetryAt":      cmp.Or(existing.NextRetryAt, now),
			"recipientUserIds": bson.M{"$setUnion": bson.A{bson.M{"$ifNull": bson.A{"$recipientUserIds", bson.A{}}}, bson.M{"$literal": ids}}},
		}
		if existing.FirebaseDeliveryRequested != nil {
			// Keep the first device decision, even if a concurrent enqueue added an empty snapshot.
			additional := maps.Clone(snapshot)
			for _, user := range existing.RecipientUserIDs {
				delete(additional, user)
			}
			set["firebaseDevices"] = bson.M{"$mergeObjects": bson.A{bson.M{"$literal": additional}, bson.M{"$ifNull": bson.A{"$firebaseDevices", bson.M{}}}}}
		}
		update := mongo.Pipeline{bson.D{{Key: "$set", Value: set}}}
		if existing.DeliveryStrategy != "topic" {
			decision := bson.M{"$cond": bson.A{bson.M{"$gte": bson.A{bson.M{"$size": "$recipientUserIds"}, multicast}}, "multicast", "direct"}}
			update = append(update, bson.D{{Key: "$set", Value: bson.M{"deliveryStrategy": decision}}})
		}
		saved, err = store.One[document.NotificationOutboxItem](outbox.FindOneAndUpdate(ctx, bson.M{"_id": existing.ID, "status": "pending"}, update, options.FindOneAndUpdate().SetReturnDocument(options.After)))
		if err != nil {
			return nil, err
		}
	}
	if saved == nil {
		// If a sender has already claimed the old row, create a separate pending delivery.
		row["recipientUserIds"], row["firebaseDevices"] = ids, snapshot
		row["updatedDate"], row["updatedUser"] = now, i.CreatedUser
		saved = new(document.NotificationOutboxItem)
		err = outbox.FindOneAndUpdate(ctx, bson.M{"_id": id}, bson.M{"$setOnInsert": row}, options.FindOneAndUpdate().SetUpsert(true).SetReturnDocument(options.After)).Decode(saved)
		if mongo.IsDuplicateKeyError(err) {
			err = outbox.FindOne(ctx, bson.M{"_id": id}).Decode(saved)
		}
		if err != nil {
			return nil, err
		}
	}
	o.refreshPending(ctx, now)
	if err := o.materialize(ctx, saved, now); err != nil {
		return nil, err
	}
	if saved.EntityType == "app-admin" || saved.EntityType == "operator" {
		events := integrations.Webhooks{DB: o.DB, Product: o.Routing.Workspaces != nil}
		if err := events.EnqueueRoleAttention(ctx, integration.RoleAttention{ID: string(saved.ID), EntityType: saved.EntityType, NotificationType: saved.NotificationType, RecipientUserIDs: saved.RecipientUserIDs}); err != nil {
			return nil, err
		}
	}
	return &api.Receipt{ID: string(saved.ID), SyncKey: saved.SyncKey}, nil
}

func threshold(p map[string]string, key string, fallback int) int {
	if n, err := strconv.Atoi(p[key]); err == nil {
		return max(1, n)
	}
	return fallback
}
