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

	"github.com/fssrepository/myscoutee-base/server/go/domain/integrations/api"
	"github.com/fssrepository/myscoutee-base/server/go/domain/integrations/document"
	"github.com/fssrepository/myscoutee-base/server/go/domain/integrations/dto"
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
