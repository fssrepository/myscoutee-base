package service

import (
	"context"
	"crypto/subtle"
	"encoding/json"
	"errors"
	"fmt"
	"net"
	"slices"
	"strings"
	"sync"
	"time"

	store "github.com/fssrepository/myscoutee-base/server/go/common/mongo"
	"github.com/fssrepository/myscoutee-base/server/go/common/util"
	"github.com/fssrepository/myscoutee-base/server/go/domain/integrations/api"
	"github.com/fssrepository/myscoutee-base/server/go/domain/integrations/document"
	"github.com/fssrepository/myscoutee-base/server/go/domain/integrations/dto"
	"github.com/fssrepository/myscoutee-base/server/go/domain/integrations/repository"
	platform "github.com/fssrepository/myscoutee-base/server/go/domain/platform/service"
	"go.mongodb.org/mongo-driver/v2/bson"
	"go.mongodb.org/mongo-driver/v2/mongo"
	"go.mongodb.org/mongo-driver/v2/mongo/options"
)

type EventOwnership func(context.Context, *mongo.Database, string, string, string) (bool, error)
type MCPEvents struct {
	DB        *mongo.Database
	Client    *api.IntegrationClientIdentity
	Audience  EventAudience
	Ownership EventOwnership
	Callbacks *Callbacks
	Refresh   func(context.Context) (EventAudience, bool)
}

type ProtocolError dto.Failure

func (e *ProtocolError) Error() string { return e.Message }
func eventError(code int32, message, reason string) *ProtocolError {
	key := "reason"
	if code == -32013 {
		key = "limit"
	}
	return &ProtocolError{Code: code, Message: message, Data: map[string]string{key: reason}}
}
func invalidSubscription(reason string) error {
	return eventError(-32602, "Invalid event subscription", reason)
}

var eventDenied = eventError(-32012, "Event access denied", "access_denied")
var eventConflict = eventError(-32000, "Subscription changed concurrently; retry", "conflict")
var subscriptionLock sync.Mutex

func validateEvent(r dto.Request, product, subscribing bool) (string, error) {
	resource, ok := r.Arguments["resourceId"].(string)
	validName := r.Name == OperatorAttention || product && slices.Contains([]string{AdminAttention, AssetChanged, EventChanged, EventEncounters}, r.Name)
	if !validName || !ok || len(r.Arguments) != 1 || resource == "" || strings.TrimSpace(resource) != resource || util.Length(resource) > 200 || r.Delivery == nil || r.Delivery.Mode != "webhook" {
		return "", invalidSubscription("invalid_arguments")
	}
	if _, err := CallbackURL(r.Delivery.URL); err != nil {
		return "", invalidSubscription("invalid_callback_url")
	}
	if subscribing {
		if _, err := Sign(r.Delivery.Secret, "", "", nil); err != nil {
			return "", invalidSubscription("invalid_signing_secret")
		}
	}
	if r.Cursor != nil {
		return "", invalidSubscription("replay_not_supported")
	}
	return resource, nil
}

func eventIdentity(c *api.IntegrationClientIdentity, r dto.Request, resource string) string {
	var canonical strings.Builder
	for _, s := range []string{c.OwnerUserID, c.TokenID, c.ClientID, r.Delivery.URL, r.Name, resource} {
		fmt.Fprintf(&canonical, "%d:%s", util.Length(s), s)
	}
	return "sub_" + hash(canonical.String())
}

func (s MCPEvents) RequireResource(ctx context.Context, a EventAudience, name, id string) error {
	if !slices.Contains(a.names(), name) {
		return eventDenied
	}
	if name == OperatorAttention || name == AdminAttention {
		if id != "node" {
			return eventDenied
		}
		return nil
	}
	if s.Ownership == nil {
		return eventDenied
	}
	ok, err := s.Ownership(ctx, s.DB, s.Client.OwnerUserID, name, id)
	if err != nil {
		return err
	}
	if !ok {
		return eventDenied
	}
	return nil
}

func (s MCPEvents) verify(ctx context.Context, id string, d *dto.Delivery) error {
	challenge := util.UUID() + util.UUID()
	body, _ := json.Marshal(bson.M{"type": "verification", "challenge": challenge})
	res, err := s.Callbacks.Send(ctx, CallbackRequest{URL: d.URL, SubscriptionID: id, MessageID: "msg_verification_" + util.UUID(), Secret: d.Secret, Body: body, Verification: true}, nil)
	var timeout net.Error
	var reply struct {
		Challenge string `json:"challenge"`
	}
	switch {
	case errors.Is(err, ErrThrottled):
		return eventError(-32013, "Callback verification is throttled; retry later", "callback_rate")
	case errors.As(err, &timeout) && timeout.Timeout():
		return eventError(-32015, "Callback verification timed out", "timeout")
	case err != nil || res.Status < 200 || res.Status >= 300 || json.Unmarshal(res.Body, &reply) != nil || subtle.ConstantTimeCompare([]byte(reply.Challenge), []byte(challenge)) != 1:
		return eventError(-32015, "Callback verification failed", "challenge_failed")
	}
	return nil
}

func QueueFull(ctx context.Context, db *mongo.Database, owner string, additional int64) (bool, error) {
	c := db.Collection(document.IntegrationWebhookDeliveryCollection)
	filter := bson.M{"protocol": "mcp-events", "status": bson.M{"$in": bson.A{"PENDING", "RETRY", "SENDING"}}}
	for _, limit := range []int64{10000, 1000} {
		if limit == 1000 {
			filter["ownerUserId"] = owner
		}
		n, err := c.CountDocuments(ctx, filter, options.Count().SetLimit(limit))
		if err != nil || n+additional >= limit {
			return true, err
		}
	}
	return false, nil
}

func (s MCPEvents) checkLimit(ctx context.Context, now time.Time) error {
	n, err := repository.SubscriptionCount(ctx, s.DB, s.Client.OwnerUserID, now)
	if err != nil {
		return err
	}
	if n >= 100 {
		return eventError(-32013, "Event subscription limit reached", "subscriptions")
	}
	return nil
}

func activeSubscription(v *document.MCPEventSubscription, now time.Time) bool {
	return v != nil && v.Enabled && v.ExpiresAt != nil && v.ExpiresAt.After(now)
}

func storeSubscription(ctx context.Context, c *mongo.Collection, v *document.MCPEventSubscription, create bool) error {
	previous := v.Version
	version := int64(0)
	if previous != nil {
		version = *previous + 1
	}
	v.Version = &version
	if create {
		_, err := c.InsertOne(ctx, v)
		if mongo.IsDuplicateKeyError(err) {
			return eventConflict
		}
		return err
	}
	result, err := c.ReplaceOne(ctx, bson.M{"_id": v.ID, "version": previous}, v)
	if err != nil {
		return err
	}
	if result.MatchedCount != 1 {
		return eventConflict
	}
	return nil
}

func (s MCPEvents) Unsubscribe(ctx context.Context, r dto.Request) error {
	resource, err := validateEvent(r, s.Audience.Product, false)
	if err != nil {
		return err
	}
	c := s.DB.Collection(document.MCPEventSubscriptionCollection)
	v, err := store.One[document.MCPEventSubscription](c.FindOne(ctx, bson.M{"_id": eventIdentity(s.Client, r, resource)}))
	if err != nil || v == nil {
		return err
	}
	v.Enabled = false
	v.Generation = util.UUID()
	v.Secret, v.PreviousSecret, v.VerifiedUntil = nil, nil, nil
	after := time.Now().Add(7 * 24 * time.Hour)
	v.DeleteAfter = &after
	return storeSubscription(ctx, c, v, false)
}

func (s MCPEvents) Subscribe(ctx context.Context, r dto.Request) (*dto.Subscribed, error) {
	client := s.Client
	if client.AccessMode != dto.Full {
		return nil, eventDenied
	}
	resource, err := validateEvent(r, s.Audience.Product, true)
	if err != nil {
		return nil, err
	}
	if err = s.RequireResource(ctx, s.Audience, r.Name, resource); err != nil {
		return nil, err
	}
	full, err := QueueFull(ctx, s.DB, client.OwnerUserID, 0)
	if err != nil {
		return nil, err
	}
	if full {
		return nil, eventError(-32013, "Event delivery queue is full", "pending_deliveries")
	}
	ttl := int64(86400000)
	if r.TtlMs != nil {
		ttl = min(ttl, *r.TtlMs)
	}
	if ttl < 1 {
		return nil, invalidSubscription("invalid_ttl")
	}
	now := time.Now()
	id := eventIdentity(client, r, resource)
	c := s.DB.Collection(document.MCPEventSubscriptionCollection)
	v, err := store.One[document.MCPEventSubscription](c.FindOne(ctx, bson.M{"_id": id}))
	if err != nil {
		return nil, err
	}
	if !activeSubscription(v, now) {
		if err = s.checkLimit(ctx, now); err != nil {
			return nil, err
		}
	}
	d := r.Delivery
	secretHash := hash(d.Secret)
	encrypted, err := (platform.DeploymentSecrets{}).Encrypt("mcp-events/"+id, d.Secret)
	if err != nil {
		return nil, err
	}
	cached, err := repository.VerifiedCallback(ctx, s.DB, client.OwnerUserID, client.TokenID, client.ClientID, d.URL, secretHash, now)
	if err != nil {
		return nil, err
	}
	var verified time.Time
	if cached != nil && cached.VerifiedUntil != nil {
		verified = *cached.VerifiedUntil
	} else {
		if err = s.verify(ctx, id, d); err != nil {
			return nil, err
		}
		verified = time.Now().Add(5 * time.Minute)
	}
	// A callback can outlive an authorization or a workspace membership.
	audience, ok := s.Refresh(ctx)
	if !ok {
		return nil, eventDenied
	}
	if err = s.RequireResource(ctx, audience, r.Name, resource); err != nil {
		return nil, err
	}

	subscriptionLock.Lock()
	defer subscriptionLock.Unlock()
	now = time.Now()
	create := v == nil
	activating := !activeSubscription(v, now)
	if activating {
		if err = s.checkLimit(ctx, now); err != nil {
			return nil, err
		}
	}
	if create {
		v = &document.MCPEventSubscription{ID: store.MongoID(id)}
	}
	if activating || v.GrantID != client.GrantID {
		v.Generation = util.UUID()
	}
	if v.Secret != nil && v.SecretHash != secretHash {
		until := now.Add(120 * time.Second)
		v.PreviousSecret, v.PreviousSecretUntil = v.Secret, &until
	} else if v.PreviousSecretUntil != nil && !v.PreviousSecretUntil.After(now) {
		v.PreviousSecret, v.PreviousSecretUntil = nil, nil
	}
	v.OwnerUserID, v.TokenID, v.ClientID, v.GrantID = client.OwnerUserID, client.TokenID, client.ClientID, client.GrantID
	v.Name, v.ResourceID, v.CallbackURL = r.Name, resource, d.URL
	v.Secret, v.SecretHash, v.VerifiedUntil = &encrypted, secretHash, &verified
	expires := now.Add(time.Duration(ttl) * time.Millisecond)
	after := expires.Add(7 * 24 * time.Hour)
	v.ExpiresAt, v.DeleteAfter = &expires, &after
	truncated := v.Truncated
	v.Truncated, v.Enabled = false, true
	if err = storeSubscription(ctx, c, v, create); err != nil {
		return nil, err
	}
	return &dto.Subscribed{ID: id, RefreshBefore: util.ISO(expires), Truncated: truncated}, nil
}

func MatchingSubscription(v *document.MCPEventSubscription, d *document.IntegrationWebhookDelivery, now time.Time) bool {
	return activeSubscription(v, now) && v.Generation == d.SubscriptionGeneration && v.OwnerUserID == d.OwnerUserID && v.Name == d.EventType && v.ResourceID == d.ResourceExternalID
}

func (s MCPEvents) Deliver(ctx context.Context, v *document.MCPEventSubscription, d *document.IntegrationWebhookDelivery, permit *DeliveryPermit) (int, error) {
	if err := s.RequireResource(ctx, s.Audience, v.Name, v.ResourceID); err != nil {
		if errors.Is(err, eventDenied) {
			return 410, nil
		}
		return 0, err
	}
	if v.Secret == nil {
		return 410, nil
	}
	purpose := "mcp-events/" + string(v.ID)
	crypto := platform.DeploymentSecrets{}
	secret, err := crypto.Decrypt(purpose, *v.Secret)
	if err != nil {
		return 0, err
	}
	var previous *string
	if v.PreviousSecret != nil && v.PreviousSecretUntil != nil && v.PreviousSecretUntil.After(time.Now()) {
		value, e := crypto.Decrypt(purpose, *v.PreviousSecret)
		if e != nil {
			return 0, e
		}
		previous = &value
	}
	response, err := s.Callbacks.Send(ctx, CallbackRequest{URL: v.CallbackURL, SubscriptionID: string(v.ID), MessageID: string(d.ID), Body: []byte(d.PayloadJson), Secret: secret, PreviousSecret: previous}, permit)
	if err != nil {
		return 0, err
	}
	if response.Status == 410 {
		v.Enabled = false
		v.Secret, v.PreviousSecret, v.VerifiedUntil = nil, nil, nil
		v.Generation = util.UUID()
		after := time.Now().Add(7 * 24 * time.Hour)
		v.DeleteAfter = &after
		err = storeSubscription(ctx, s.DB.Collection(document.MCPEventSubscriptionCollection), v, false)
	}
	return response.Status, err
}
