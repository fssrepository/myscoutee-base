package controller

import (
	"context"
	"errors"
	"io"
	"net/http"
	"net/http/httptest"
	"slices"
	"strings"
	"testing"

	chat "github.com/fssrepository/myscoutee-base/server/go/domain/chat/controller"
	"github.com/fssrepository/myscoutee-base/server/go/domain/integrations/api"
	"github.com/fssrepository/myscoutee-base/server/go/domain/integrations/config"
	"github.com/fssrepository/myscoutee-base/server/go/domain/integrations/dto"
	"github.com/fssrepository/myscoutee-base/server/go/domain/integrations/service"
	"github.com/fssrepository/myscoutee-base/server/go/internal/accounttest"
	mt "github.com/fssrepository/myscoutee-base/server/go/internal/mongotest"
	"go.mongodb.org/mongo-driver/v2/bson"
	"go.mongodb.org/mongo-driver/v2/mongo"
)

func TestIntegrationReadEndpoints(t *testing.T) {
	count := mt.Rows("users", bson.M{"n": 0})
	for _, tc := range []struct {
		path     string
		mode     dto.Mode
		replies  []bson.D
		status   int
		contains string
	}{
		{"connect", dto.Full, nil, 200, `"profileId":"owner"`},
		{"connect", dto.Write, nil, 200, `"operations":[]`},
		{"watch", dto.Write, nil, 200, `"id":"owner"`},
		{"extension", dto.Full, nil, 200, `"product":true`},
		{"notifications", dto.Write, nil, 403, ""},
		{"notifications?limit=0", dto.Read, nil, 400, ""},
		{"notifications?limit=101", dto.Read, nil, 400, ""},
		{"notifications?limit=a", dto.Read, nil, 400, ""},
		{"notifications?cursor=unknown", dto.Full, nil, 400, ""},
		{"notifications", dto.Full, []bson.D{mt.Failure()}, 503, ""},
		{"notifications?limit=8", dto.Read, []bson.D{count, count, mt.Rows("notifications")}, 200, `"muted":true`},
		{"chats?limit=20", dto.Read, []bson.D{mt.Failure()}, 503, ""},
		{"chats/absent", dto.Full, []bson.D{mt.Rows("chats"), mt.Rows("chats")}, 404, ""},
		{"chats/absent/messages?limit=100", dto.Full, []bson.D{mt.Rows("chats"), mt.Rows("chats"), mt.Rows("chats")}, 404, ""},
		{"query/admin/overview", dto.Read, nil, 403, ""},
		{"mcp/events", dto.Full, nil, 403, ""},
	} {
		t.Run(tc.path, func(t *testing.T) {
			token := mt.Value(bson.M{"_id": "token", "ownerUserId": "owner", "expiresAtIso": "2099-01-01T00:00:00Z", "scope": service.API})
			profile := mt.Rows("users", bson.M{"userId": "owner", "accountUserId": "parent", "notificationPreferences": bson.M{"muted": true}, "integrationAccess": bson.M{"clients": bson.M{"token": tc.mode}}})
			auth, f := accounttest.New(t, append([]bson.D{token, mt.Written(1), profile}, tc.replies...)...)
			c := Config{Product: func(bind Bind) {
				bind("GET /integrations/v1/extension", func(*config.Client, *http.Request) (bson.M, int) { return bson.M{"product": true}, 200 })
			},
				Webhook: &Watch{Configure: func(_ context.Context, db *mongo.Database, id *api.IntegrationClientIdentity, _ io.Reader) (bson.M, int) {
					if db != f.DB {
						t.Fatal("incorrect database")
					}
					return bson.M{"id": id.OwnerUserID}, 200
				}}}
			mux := http.NewServeMux()
			c.registerAPI(mux, auth, chat.ChatState{})
			method := "GET"
			if tc.path == "connect" || tc.path == "watch" {
				method = "POST"
			}
			r := httptest.NewRequest(method, "/integrations/v1/"+tc.path, nil)
			w := httptest.NewRecorder()
			mux.ServeHTTP(w, r)
			if w.Code != 401 || len(f.Commands) != 1 {
				t.Fatal(w.Code)
			}
			r.Header.Set("Authorization", "Bearer msc_test")
			r.Header.Set("X-MyScoutee-Client-Id", "00000000-0000-0000-0000-000000000001")
			w = httptest.NewRecorder()
			mux.ServeHTTP(w, r)
			if w.Code != tc.status || !strings.Contains(w.Body.String(), tc.contains) || w.Header().Get("Cache-Control") != "no-store" {
				t.Fatal(w.Code, w.Body.String(), len(f.Commands))
			}
		})
	}
}

func TestIntegrationCapabilitiesAndAdminStats(t *testing.T) {
	request := httptest.NewRequest("GET", "/", nil)
	c := Config{Capabilities: func(_ context.Context, _ *mongo.Database, _ bson.M, read bool) ([]string, []bson.M, int) {
		if !read {
			return nil, nil, 503
		}
		return []string{"custom"}, []bson.M{{"id": "team"}}, 200
	}}
	id := &api.IntegrationClientIdentity{OwnerUserID: "owner", Scope: service.API, AccessMode: dto.Full}
	client := &config.Client{IntegrationClientIdentity: id, Profile: bson.M{"userId": "owner", "hostTier": "admin", "activities": bson.M{"adminJobs": 3, "chat": bson.M{"all": 9, "supportCases": bson.M{"pending": 1, "warned": 2, "picked": 3}}}}}
	for _, tc := range []struct {
		admin, operator bool
		want            []string
	}{
		{false, false, []string{"custom"}},
		{true, false, []string{"adminOverview"}},
		{false, true, []string{"operatorMeasurements", "operatorRevenueReports"}},
		{true, true, []string{"adminOverview", "operatorMeasurements", "operatorRevenueReports"}},
	} {
		client.Admin, client.Operator = tc.admin, tc.operator
		got, status := c.connect(client, request)
		if status != 200 || !slices.Equal(got["operations"].([]string), tc.want) {
			t.Fatal(got, status)
		}
	}
	client.Admin, client.Operator = false, false
	id.AccessMode = dto.Write
	if _, status := c.connect(client, request); status != 503 {
		t.Fatal(status)
	}
	client.Admin = true
	if _, status := c.adminOverview(client, request); status != 403 {
		t.Fatal(status)
	}
	id.AccessMode = dto.Full
	chatRows := mt.Rows("chats", bson.M{"dateIso": "recent"})
	f := mt.New(t, mt.Failure(), chatRows, chatRows, mt.Rows("chats"))
	client.Accounts.DB = f.DB
	if _, status := c.adminOverview(client, request); status != 503 {
		t.Fatal(status)
	}
	c.AdminStatistics = func(context.Context, *mongo.Database) (bson.M, int64, int64, error) {
		return nil, 0, 0, errors.New("offline")
	}
	if _, status := c.adminOverview(client, request); status != 503 {
		t.Fatal(status)
	}
	c.AdminStatistics = func(context.Context, *mongo.Database) (bson.M, int64, int64, error) {
		return bson.M{"users": 8}, 4, 5, nil
	}
	got, status := c.adminOverview(client, request)
	if status != 200 {
		t.Fatal(status)
	}
	a := got["attention"].(bson.M)
	if a["unreadVersion"] != "recent" || a["unresolvedFeedback"] != int64(5) || a["unresolvedReports"] != int64(4) || a["supportCases"] != 6 || a["unreadMessages"] != 9 || a["failedJobs"] != 3 {
		t.Fatal(a)
	}
	id.Scope = service.Admin
	client.Admin = false
	c.AdminStatistics = nil
	if got, status := c.adminOverview(client, request); status != 200 || got["statistics"] != nil {
		t.Fatal(got, status)
	}
}

func TestEventEndpointsRequireOneBoundedDocument(t *testing.T) {
	routes := map[string]ClientHandler{}
	Config{}.registerEvents(func(route string, admin bool, h ClientHandler) {
		if admin {
			t.Error(route)
		}
		routes[route] = h
	})
	id := &api.IntegrationClientIdentity{OwnerUserID: "owner", TokenID: "token", Scope: service.MCP, AccessMode: dto.Full}
	f := mt.New(t, mt.Failure(), mt.Rows("subscriptions"))
	client := &config.Client{IntegrationClientIdentity: id, Operator: true}
	client.Accounts.DB = f.DB
	call := func(method, suffix, body string, want int) bson.M {
		t.Helper()
		path := "/integrations/v1/mcp/events" + suffix
		got, status := routes[method+" "+path](client, httptest.NewRequest(method, path, strings.NewReader(body)))
		if status != want {
			t.Errorf("%s %s (%d bytes): got %d want %d", method, suffix, len(body), status, want)
		}
		return got
	}
	call("GET", "", "", 403)
	id.GrantID = "grant"
	if call("GET", "", "", 200)["result"] == nil {
		t.Fatal("no catalog")
	}
	exact := "{}" + strings.Repeat(" ", 65534)
	for _, suffix := range []string{"/subscribe", "/unsubscribe"} {
		for _, bad := range []string{"{", "{} {}", exact + " ", exact + " {}"} {
			call("POST", suffix, bad, 400)
		}
		if call("POST", suffix, exact, 200)["error"] == nil {
			t.Fatal("missing protocol error")
		}
	}
	const valid = `{"name":"operator.attention","arguments":{"resourceId":"node"},"delivery":{"mode":"webhook","url":"https://events.example.org/notify"}}`
	call("POST", "/unsubscribe", valid, 503)
	if call("POST", "/unsubscribe", valid, 200)["result"] == nil {
		t.Fatal("unsubscribe failed")
	}
}

func TestIntegrationRejectsAdditionalJSONBeforeWriting(t *testing.T) {
	for _, path := range []string{"/integrations/tokens", "/integrations/mcp/clients", "/mcp/oauth/register", "/integrations/settings", "/integrations/mcp/authorization", "/integrations/mcp/consent"} {
		t.Run(path, func(t *testing.T) {
			auth, f := accounttest.New(t, endpoint())
			mux := http.NewServeMux()
			Config{}.Register(mux, auth, chat.ChatState{})
			method := "POST"
			if strings.HasSuffix(path, "/settings") {
				method = "PUT"
			}
			w := httptest.NewRecorder()
			mux.ServeHTTP(w, accounttest.Member(method, path, `{"name":"app"} {}`))
			if w.Code != 400 {
				t.Errorf("status %d", w.Code)
			}
			for _, cmd := range f.Commands[1:] {
				if cmd.Lookup("find").Type == 0 || cmd.Lookup("find").StringValue() != "deploymentConfigurations" {
					t.Error("unexpected storage access", cmd.Index(0).Key())
				}
			}
		})
	}
}

func TestIntegrationResponseAndRoleBoundaries(t *testing.T) {
	if value, status := Found[int](nil); value != nil || status != 404 {
		t.Fatal(value, status)
	}
	n := 42
	if value, status := Found(&n); value != &n || status != 200 {
		t.Fatal(value, status)
	}
	if got, status := notificationPage(nil, mongo.ErrNoDocuments); got != nil || status != 404 {
		t.Fatal(got, status)
	}
	if (dto.Delivery{Mode: "webhook", Secret: "sensitive"}).String() != "Delivery[mode=webhook, credentials=redacted]" {
		t.Fatal("delivery credentials exposed")
	}
	c := Config{}
	req := httptest.NewRequest("GET", "/", nil)
	id := &api.IntegrationClientIdentity{Scope: service.API, AccessMode: dto.Write}
	client := &config.Client{IntegrationClientIdentity: id, Admin: true, Operator: true}
	for _, admin := range []bool{true, false} {
		client.Admin = admin
		if _, status := c.configureWatch(client, req); status != 403 {
			t.Fatal(status)
		}
		if got, status := c.connect(client, req); status != 200 || len(got["operations"].([]string)) != 0 {
			t.Fatal(got, status)
		}
		if _, status := c.adminOverview(client, req); status != 403 {
			t.Fatal(status)
		}
		id.AccessMode = dto.Read
	}
	client.Admin = true
	if _, status := c.adminOverview(client, req); status != 403 {
		t.Fatal(status)
	}
	t.Setenv("INTEGRATION_EVENTS_MAX_CONCURRENT", "1")
	callbacks := configuredCallbacks()
	p := callbacks.ReserveDelivery()
	if p == nil || callbacks.ReserveDelivery() != nil {
		t.Fatal("concurrency setting ignored")
	}
	p.Close()
}
