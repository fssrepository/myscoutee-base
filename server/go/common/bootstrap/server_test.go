package bootstrap

import (
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"net/http/httptest"
	"slices"
	"strings"
	"testing"
	"time"

	"go.mongodb.org/mongo-driver/v2/mongo"
)

func TestSessionDatabaseSelection(t *testing.T) {
	db := Databases{Real: new(mongo.Database), Demo: new(mongo.Database)}
	for _, tc := range []struct {
		name, path, kind, media, auth string
		demo, allowed                 bool
	}{
		{"default", "/api/chat", "", "", "", false, false},
		{"session query", "/api/chat?sessionKind=Demo", "", "", "", true, true},
		{"session header", "/api/chat", " DeMo ", "", "", true, true},
		{"admin", "/api/admin/settings", "demo", "", "", true, false},
		{"operator", "/operator", "demo", "", "", true, false},
		{"metrics", "/metrics", "demo", "", "", true, false},
		{"shutdown", "/shutdown", "demo", "", "", true, false},
		{"media cookie", "/api/media/private", "", "demo.session", "", true, false},
		{"media ignores header", "/media/private", "demo", "real.session", "", false, true},
		{"media missing cookie", "/api/media/private?sessionKind=demo", "", "", "", false, true},
		{"demo login", "/api/auth/demo-users", "", "", "", true, false},
		{"mcp bearer", "/api/events", "", "", "Bearer mca_local", true, false},
		{"oauth", "/mcp/oauth/login", "", "", "", true, false},
	} {
		t.Run(tc.name, func(t *testing.T) {
			t.Setenv("FIREBASE_ENABLED", "false")
			t.Setenv("SPRING_PROFILES_ACTIVE", "local")
			r := httptest.NewRequest("GET", tc.path, nil)
			r.Header.Set("X-App-Session-Kind", tc.kind)
			r.Header.Set("Authorization", tc.auth)
			if tc.media != "" {
				r.AddCookie(&http.Cookie{Name: "myscoutee_media_session", Value: tc.media})
			}
			if got := db.For(r); (got == db.Demo) != tc.demo || got == nil {
				t.Error("wrong database")
			}
			if AllowedDemo(r) != tc.allowed {
				t.Error("wrong demo route decision")
			}
		})
	}
	for _, cfg := range [][2]string{{"prod", "false"}, {"local", "true"}} {
		t.Setenv("SPRING_PROFILES_ACTIVE", cfg[0])
		t.Setenv("FIREBASE_ENABLED", cfg[1])
		r := httptest.NewRequest("GET", "/api/mcp/oauth/login?sessionKind=demo", nil)
		if db.For(r) != db.Real {
			t.Fatal("MCP followed caller-supplied mode")
		}
	}
	if AllowedDemo(nil) {
		t.Error("nil request allowed")
	}
}

func TestAcrossRunsEachDatabaseOnceAndJoinsFailures(t *testing.T) {
	a, b := new(mongo.Database), new(mongo.Database)
	first, second := errors.New("first"), errors.New("second")
	for _, pair := range [][]*mongo.Database{{a}, {a, b}} {
		db := Databases{Real: pair[0], Demo: pair[len(pair)-1]}
		var got []*mongo.Database
		err := db.Across(func(d *mongo.Database) error {
			got = append(got, d)
			if d == a {
				return first
			}
			return second
		})
		if !slices.Equal(got, pair) || !errors.Is(err, first) || errors.Is(err, second) != (len(pair) == 2) {
			t.Fatalf("database visits %v, failures %v", got, err)
		}
	}
}

func TestRejectExcludesRequestData(t *testing.T) {
	r := httptest.NewRequest("POST", "/accounts?user=private", strings.NewReader("private"))
	w := httptest.NewRecorder()
	Reject(w, r, 403)
	var body struct {
		Timestamp, Error, Path string
		Status                 int
	}
	if err := json.Unmarshal(w.Body.Bytes(), &body); err != nil {
		t.Fatal(err)
	}
	if w.Code != 403 || body.Status != 403 || body.Error != "Forbidden" || body.Path != "/accounts" || strings.Contains(w.Body.String(), "private") {
		t.Fatal(w.Body.String())
	}
	if _, err := time.Parse(time.RFC3339, body.Timestamp); err != nil {
		t.Fatal(err)
	}
}

func TestBootstrapSeparateManagementAndApplicationRoutes(t *testing.T) {
	// Use an unallocated loopback port and never issue a database query.
	t.Setenv("SPRING_MONGODB_URI", "mongodb://127.0.0.1:1")
	t.Setenv("MONGODB_DEMO_URI", "mongodb://127.0.0.1:1")
	t.Setenv("MONGODB_DATABASE", "live")
	t.Setenv("MONGODB_DEMO_DATABASE", "demo")
	t.Setenv("MONGODB_REPLICA_SET", "")
	t.Setenv("SPRING_DATA_REDIS_HOST", "127.0.0.1")
	t.Setenv("SPRING_DATA_REDIS_PORT", "0")
	t.Setenv("SERVER_PORT", "8089")
	register := func(_ context.Context, mux *http.ServeMux, db Databases) error {
		if db.Real.Name() != "live" || db.Demo.Name() != "demo" || len(db.Changes) != 2 {
			t.Error("databases not isolated")
		}
		mux.HandleFunc("GET /sample", func(w http.ResponseWriter, r *http.Request) {
			if _, ok := r.Context().Deadline(); !ok {
				t.Error("missing deadline")
			}
			JSON(w, 200, "a&b")
		})
		return nil
	}
	serve := func(_ context.Context, s *http.Server, health http.Handler) error {
		if health == nil || s.Addr != ":8089" || s.ReadHeaderTimeout <= 0 {
			t.Fatal("missing server configuration")
		}
		ctx, cancel := context.WithCancel(t.Context())
		cancel()
		unavailable := httptest.NewRecorder()
		health.ServeHTTP(unavailable, httptest.NewRequestWithContext(ctx, "GET", "/health", nil))
		if unavailable.Code != http.StatusServiceUnavailable || !strings.Contains(unavailable.Body.String(), "DOWN") {
			t.Fatal(unavailable.Code, unavailable.Body.String())
		}
		for _, tc := range []struct {
			path string
			want int
		}{{"/sample", 200}, {"/health", 401}, {"/unknown", 401}} {
			w := httptest.NewRecorder()
			s.Handler.ServeHTTP(w, httptest.NewRequest("GET", tc.path, nil))
			if w.Code != tc.want || w.Header().Get("X-Frame-Options") != "DENY" || !strings.Contains(w.Header().Get("Cache-Control"), "no-store") {
				t.Fatalf("%s %d %v", tc.path, w.Code, w.Header())
			}
			if tc.want == 200 && w.Body.String() != "\"a&b\"\n" {
				t.Fatal(w.Body.String())
			}
		}
		return nil
	}
	if err := RunWithServer("", serve, register); err != nil {
		t.Fatal(err)
	}
	if err := RunWithServer("", serve, func(context.Context, *http.ServeMux, Databases) error { return errors.New("private") }); err == nil || strings.Contains(err.Error(), "private") {
		t.Fatalf("registration error: %v", err)
	}
	t.Setenv("SPRING_MONGODB_URI", "invalid-uri")
	if err := RunWithServer("", serve); err == nil || strings.Contains(err.Error(), "invalid-uri") {
		t.Fatalf("configuration error: %v", err)
	}
}
