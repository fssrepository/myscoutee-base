package service

import (
	"context"
	"encoding/base64"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"testing"
	"time"

	store "github.com/fssrepository/myscoutee-base/server/go/common/mongo"
	"github.com/fssrepository/myscoutee-base/server/go/domain/integrations/api"
	"github.com/fssrepository/myscoutee-base/server/go/domain/integrations/document"
	"github.com/fssrepository/myscoutee-base/server/go/domain/integrations/dto"
	platform "github.com/fssrepository/myscoutee-base/server/go/domain/platform/service"
	mt "github.com/fssrepository/myscoutee-base/server/go/internal/mongotest"
	"github.com/fssrepository/myscoutee-base/server/go/internal/testhttp"
	"go.mongodb.org/mongo-driver/v2/bson"
)

func eventFixture(t *testing.T) (MCPEvents, dto.Request) {
	t.Helper()
	key := filepath.Join(t.TempDir(), "master")
	if err := os.WriteFile(key, []byte(strings.Repeat("12", 32)), 0600); err != nil {
		t.Fatal(err)
	}
	t.Setenv("OPERATOR_CONFIGURATION_MASTER_KEY_PATH", key)
	secret := "whsec_" + base64.StdEncoding.EncodeToString([]byte(strings.Repeat("a", 32)))
	audience := EventAudience{Operator: true}
	client := &api.IntegrationClientIdentity{OwnerUserID: "user", TokenID: "connection", ClientID: clientID, AccessMode: dto.Full, GrantID: "grant"}
	return MCPEvents{Client: client, Audience: audience, Callbacks: NewCallbacks(10, 10, 1), Refresh: func(context.Context) (EventAudience, bool) { return audience, true }},
		dto.Request{Name: OperatorAttention, Arguments: map[string]any{"resourceId": "node"}, Delivery: &dto.Delivery{Mode: "webhook", URL: "https://callbacks.example/events", Secret: secret}}
}
func TestSubscriptionVerificationDeliveryAndCancellation(t *testing.T) {
	s, r := eventFixture(t)
	ctx := t.Context()
	id := eventIdentity(s.Client, r, "node")
	verifications, deliveries := 0, 0
	s.Callbacks.client.Transport = testhttp.Transport(func(req *http.Request) (*http.Response, error) {
		body, err := io.ReadAll(req.Body)
		if err != nil {
			t.Fatal(err)
		}
		msg := req.Header.Get("webhook-id")
		sig, err := Sign(r.Delivery.Secret, msg, req.Header.Get("webhook-timestamp"), body)
		if err != nil || !strings.HasPrefix(req.Header.Get("webhook-signature"), sig) || req.Header.Get("X-MCP-Subscription-Id") != id || req.Method != "POST" {
			t.Fatal("missing callback identity")
		}
		status := 200
		if strings.HasPrefix(msg, "msg_verification_") {
			verifications++
			var v struct{ Challenge, Type string }
			if json.Unmarshal(body, &v) != nil || v.Type != "verification" || v.Challenge == "" {
				t.Fatal("missing challenge")
			}
		} else {
			deliveries++
			status = 410
			if msg != "delivery" || string(body) != "{}" || len(strings.Fields(req.Header.Get("webhook-signature"))) != 2 {
				t.Fatal("rotation did not sign with both keys")
			}
		}
		return &http.Response{StatusCode: status, Body: io.NopCloser(strings.NewReader(string(body)))}, nil
	})
	f := mt.New(t, countReply(0), countReply(0), mt.Rows("subscriptions"), countReply(0), mt.Rows("subscriptions"), countReply(0), mt.Written(1))
	s.DB = f.DB
	got, err := s.Subscribe(ctx, r)
	if err != nil || got.ID != id || verifications != 1 {
		t.Fatal(got, err)
	}
	var v document.MCPEventSubscription
	raw := f.Commands[6].Lookup("documents", "0").Document()
	if err = bson.Unmarshal(raw, &v); err != nil || !v.Enabled || v.Secret == nil || v.Generation == "" || strings.Contains(string(raw), r.Delivery.Secret) || v.Version == nil || *v.Version != 0 {
		t.Fatal("invalid subscription", err)
	}
	first := v.Generation
	v.Truncated = true
	r.Delivery.Secret = "whsec_" + base64.StdEncoding.EncodeToString([]byte(strings.Repeat("b", 32)))
	f = mt.New(t, countReply(0), countReply(0), mt.Rows("subscriptions", v), mt.Rows("subscriptions"), mt.Written(1), mt.Written(1))
	s.DB = f.DB
	got, err = s.Subscribe(ctx, r)
	if err != nil || got.ID != id || !got.Truncated || verifications != 2 {
		t.Fatal(got, err)
	}
	raw = f.Commands[4].Lookup("updates", "0", "u").Document()
	var rotated document.MCPEventSubscription
	if err = bson.Unmarshal(raw, &rotated); err != nil || rotated.Truncated || rotated.PreviousSecret == nil || rotated.Generation != first || *rotated.Version != 1 {
		t.Fatal("incorrect renewal", err)
	}
	d := &document.IntegrationWebhookDelivery{ID: "delivery", OwnerUserID: "user", EventType: OperatorAttention, ResourceExternalID: "node", SubscriptionGeneration: first, PayloadJson: "{}"}
	if !MatchingSubscription(&rotated, d, time.Now()) {
		t.Fatal("valid delivery dropped")
	}
	permit := s.Callbacks.ReserveDelivery()
	if permit == nil || s.Callbacks.ReserveDelivery() != nil {
		t.Fatal("concurrency bound")
	}
	defer permit.Close()
	if code, err := s.Deliver(ctx, &rotated, d, permit); code != 410 || err != nil || deliveries != 1 || rotated.Enabled || rotated.Secret != nil || rotated.PreviousSecret != nil || MatchingSubscription(&rotated, d, time.Now()) {
		t.Fatal("gone callback remained active", code, err)
	}
	permit.Close()
	f = mt.New(t, mt.Rows("subscriptions", v), mt.Written(0), mt.Rows("subscriptions", v), mt.Written(1))
	s.DB = f.DB
	if err := s.Unsubscribe(ctx, r); !errors.Is(err, eventConflict) {
		t.Fatal(err)
	}
	if err := s.Unsubscribe(ctx, r); err != nil {
		t.Fatal(err)
	}
	update := f.Commands[3].Lookup("updates", "0").Document()
	if update.Lookup("u", "enabled").Boolean() || update.Lookup("u", "generation").StringValue() == first || update.Lookup("q", "version").AsInt64() != 0 {
		t.Fatal(update)
	}
}
func TestEventSubscriptionLimitsAndRoleRefresh(t *testing.T) {
	for _, tc := range []struct {
		name    string
		replies []bson.D
		code    int32
	}{
		{"global queue", []bson.D{countReply(10000)}, -32013}, {"owner queue", []bson.D{countReply(0), countReply(1000)}, -32013},
		{"subscriptions", []bson.D{countReply(0), countReply(0), mt.Rows("subscriptions"), countReply(100)}, -32013},
		{"lost role", []bson.D{countReply(0), countReply(0), mt.Rows("subscriptions"), countReply(0), mt.Rows("subscriptions", bson.M{"verifiedUntil": time.Now().Add(time.Minute)})}, -32012},
	} {
		t.Run(tc.name, func(t *testing.T) {
			s, r := eventFixture(t)
			s.Refresh = func(context.Context) (EventAudience, bool) { return EventAudience{}, false }
			s.Callbacks.client.Transport = testhttp.Transport(func(*http.Request) (*http.Response, error) { t.Fatal("unexpected callback"); return nil, nil })
			f := mt.New(t, tc.replies...)
			s.DB = f.DB
			_, err := s.Subscribe(t.Context(), r)
			var problem *ProtocolError
			if !errors.As(err, &problem) || problem.Code != tc.code || len(f.Commands) != len(tc.replies) {
				t.Fatal(err, f.Commands)
			}
		})
	}
}
func TestEventCatalogByAudience(t *testing.T) {
	for _, tc := range []struct {
		name     string
		audience EventAudience
		want     []string
	}{
		{"operator", EventAudience{Operator: true}, []string{OperatorAttention}},
		{"member", EventAudience{Product: true}, []string{EventChanged, EventEncounters, AssetChanged}},
		{"workspace", EventAudience{Product: true, Group: true}, []string{EventChanged, EventEncounters}},
		{"combined", EventAudience{Product: true, Admin: true, Operator: true}, []string{AdminAttention, OperatorAttention}},
	} {
		t.Run(tc.name, func(t *testing.T) {
			if len(tc.audience.Catalog(dto.Read)["events"].([]bson.M)) != 0 {
				t.Fatal("events without full permission")
			}
			var got []string
			for _, d := range tc.audience.Catalog(dto.Full)["events"].([]bson.M) {
				got = append(got, d["name"].(string))
				if d["payloadSchema"].(bson.M)["additionalProperties"] != false {
					t.Fatal(d)
				}
			}
			if !slices.Equal(got, tc.want) {
				t.Fatal(got)
			}
		})
	}
}
func TestWebhookQueuePrivacyAndOverflow(t *testing.T) {
	sub := document.MCPEventSubscription{ID: "id", TokenID: "connection", Generation: "gen"}
	f := mt.New(t, mt.Rows("subscriptions", sub), countReply(0), countReply(0), profile(dto.Full), mt.Written(1), mt.Rows("subscriptions", sub), countReply(9999), mt.Written(1))
	w := Webhooks{DB: f.DB, Product: true}
	n := api.RoleAttention{ID: "one", RecipientUserIDs: []string{"user"}, EntityType: "app-admin", NotificationType: "report-submitted"}
	if err := w.EnqueueRoleAttention(t.Context(), n); err != nil {
		t.Fatal(err)
	}
	var d document.IntegrationWebhookDelivery
	if err := bson.Unmarshal(f.Commands[4].Lookup("documents", "0").Document(), &d); err != nil || d.SubscriptionGeneration != "gen" || d.Status != "PENDING" || d.EventType != AdminAttention || !strings.Contains(d.PayloadJson, "report-submitted") {
		t.Fatal(d, err)
	}
	if err := w.EnqueueRoleAttention(t.Context(), n); err != nil || !f.Commands[7].Lookup("updates", "0", "u", "$set", "truncated").Boolean() {
		t.Fatal("missing overflow marker", err)
	}
	for _, name := range []string{EventChanged, EventEncounters} {
		data := eventData(name, "id", bson.M{"private": "secret", "title": strings.Repeat("x", 1300), "revision": 2, "total": 3})
		if len(data) != 3 || data["private"] != nil || name == EventChanged && len(data["title"].(string)) != 1000 || name == EventEncounters && data["total"] != 3 {
			t.Fatal(data)
		}
	}
}

func TestEndpointFallbackAndInvalidURLs(t *testing.T) {
	t.Setenv("SPRING_PROFILES_ACTIVE", "prod")
	for _, url := range []string{"", "%", "http://example.test"} {
		t.Setenv("INTEGRATION_PUBLIC_BASE_URL", url)
		db := mt.New(t, mt.Rows("deploymentConfigurations"))
		got, err := ResolveEndpoint(t.Context(), db.DB)
		if url == "" {
			if err != nil || got.Origin != "https://localhost" {
				t.Fatal(got, err)
			}
		} else if err == nil {
			t.Fatal(url, got)
		}
	}
}
func TestWebhookQueueErrorsAndRevocation(t *testing.T) {
	if err := (Webhooks{}).EnqueueRoleAttention(t.Context(), api.RoleAttention{EntityType: "other"}); err != nil {
		t.Fatal(err)
	}
	sub := mt.Rows("subscriptions", document.MCPEventSubscription{ID: "id", TokenID: "connection", Generation: "gen"})
	duplicate := bson.D{{Key: "ok", Value: 0}, {Key: "code", Value: 11000}, {Key: "errmsg", Value: "conflict"}}
	for _, tc := range []struct {
		name string
		rows []bson.D
		fail bool
	}{
		{"count", []bson.D{mt.Failure()}, true},
		{"profile error", []bson.D{countReply(0), countReply(0), mt.Failure()}, true},
		{"missing", []bson.D{countReply(0), countReply(0), mt.Rows("users")}, false},
		{"revoked", []bson.D{countReply(0), countReply(0), profile(dto.Read)}, false},
		{"invalid data", []bson.D{countReply(0), countReply(0), profile(dto.Full)}, true},
		{"insert", []bson.D{countReply(0), countReply(0), profile(dto.Full), mt.Failure()}, true},
		{"duplicate", []bson.D{countReply(0), countReply(0), profile(dto.Full), duplicate}, false},
	} {
		t.Run(tc.name, func(t *testing.T) {
			f := mt.New(t, append([]bson.D{sub}, tc.rows...)...)
			data := bson.M{}
			if tc.name == "invalid data" {
				data["total"] = make(chan int)
			}
			err := (Webhooks{DB: f.DB}).EnqueueEvents(t.Context(), "user", EventEncounters, "event", "id", data, nil)
			if (err != nil) != tc.fail || len(f.Commands) != 1+len(tc.rows) {
				t.Fatal(err, len(f.Commands))
			}
			if len(f.Commands) == 5 && !strings.HasPrefix(f.Commands[4].Lookup("documents", "0", "_id").StringValue(), "evt_") {
				t.Fatal("missing event ID")
			}
		})
	}
}

func TestSubscriptionDenials(t *testing.T) {
	s, r := eventFixture(t)
	ctx := t.Context()
	s.Client.AccessMode = dto.Read
	if _, err := s.Subscribe(ctx, r); err != eventDenied || err.Error() != "Event access denied" {
		t.Fatal(err)
	}
	s.Client.AccessMode = dto.Full
	s.Audience = EventAudience{}
	if _, err := s.Subscribe(ctx, r); err != eventDenied {
		t.Fatal(err)
	}
	if got := (EventAudience{Product: true, Operator: true}).names(); !slices.Equal(got, []string{OperatorAttention}) {
		t.Fatal(got)
	}
	for _, mode := range []string{"encryption", "verification", "refresh"} {
		t.Run(mode, func(t *testing.T) {
			s, r := eventFixture(t)
			replies := []bson.D{countReply(0), countReply(0), mt.Rows("subscriptions"), countReply(0)}
			if mode == "encryption" {
				t.Setenv("OPERATOR_CONFIGURATION_MASTER_KEY_PATH", filepath.Join(t.TempDir(), "missing"))
			} else if mode == "verification" {
				replies = append(replies, mt.Rows("subscriptions", bson.M{}))
			} else {
				replies = append(replies, mt.Rows("subscriptions", bson.M{"verifiedUntil": time.Now().Add(time.Minute)}))
			}
			s.Refresh = func(context.Context) (EventAudience, bool) { return EventAudience{}, true }
			s.Callbacks.client.Transport = testhttp.Transport(func(*http.Request) (*http.Response, error) { return nil, io.EOF })
			f := mt.New(t, replies...)
			s.DB = f.DB
			if got, err := s.Subscribe(t.Context(), r); err == nil || got != nil || len(f.Commands) != len(replies) || (mode == "refresh") != (err == eventDenied) {
				t.Fatal(got, err, len(f.Commands))
			}
		})
	}
}

func TestSubscriptionRenewalAndDeliveryFailures(t *testing.T) {
	s, r := eventFixture(t)
	ctx := t.Context()
	id := eventIdentity(s.Client, r, "node")
	future, past := time.Now().Add(time.Hour), time.Now().Add(-time.Hour)
	key, err := (platform.DeploymentSecrets{}).Encrypt("mcp-events/"+id, r.Delivery.Secret)
	if err != nil {
		t.Fatal(err)
	}
	invalid, err := (platform.DeploymentSecrets{}).Encrypt("other", r.Delivery.Secret)
	if err != nil {
		t.Fatal(err)
	}
	v := document.MCPEventSubscription{ID: store.MongoID(id), GrantID: "old", Generation: "old", Enabled: true, ExpiresAt: &future, Secret: &key, SecretHash: hash(r.Delivery.Secret), PreviousSecret: &invalid, Name: r.Name, ResourceID: "node", CallbackURL: r.Delivery.URL}
	for _, until := range []*time.Time{&future, &past} {
		v.PreviousSecretUntil = until
		f := mt.New(t, countReply(0), countReply(0), mt.Rows("subscriptions", v), mt.Rows("subscriptions", bson.M{"verifiedUntil": future}), mt.Written(1))
		s.DB = f.DB
		if _, err := s.Subscribe(ctx, r); err != nil {
			t.Fatal(err)
		}
		var got document.MCPEventSubscription
		if err := bson.Unmarshal(f.Commands[4].Lookup("updates", "0", "u").Document(), &got); err != nil || got.Generation == v.Generation || got.GrantID != s.Client.GrantID || (got.PreviousSecret != nil) != (until == &future) {
			t.Fatal("renewal", err)
		}
	}
	if err := storeSubscription(ctx, mt.New(t, mt.Failure()).DB.Collection("subscriptions"), &v, false); err == nil {
		t.Fatal("write error lost")
	}
	calls := 0
	s.Callbacks.client.Transport = testhttp.Transport(func(*http.Request) (*http.Response, error) {
		calls++
		if calls == 1 {
			return nil, io.EOF
		}
		return testhttp.JSON(202, "{}"), nil
	})
	d := &document.IntegrationWebhookDelivery{ID: "event"}
	for _, mode := range []string{"invalid", "old invalid", "network", "expired", "missing expiry", "current"} {
		copy := v
		switch mode {
		case "invalid":
			copy.Secret = &invalid
		case "old invalid":
			copy.PreviousSecretUntil = &future
		case "missing expiry":
			copy.PreviousSecretUntil = nil
		case "current":
			copy.PreviousSecret = nil
		}
		code, err := s.Deliver(ctx, &copy, d, nil)
		if mode == "invalid" || mode == "old invalid" || mode == "network" {
			if code != 0 || err == nil {
				t.Fatal(mode, code, err)
			}
		} else if code != 202 || err != nil || !copy.Enabled {
			t.Fatal(mode, code, err)
		}
	}
	if calls != 4 {
		t.Fatal(calls)
	}
}
