package controller

import (
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"slices"
	"strings"
	"testing"

	"github.com/fssrepository/myscoutee-base/server/go/common/bootstrap"
	"github.com/fssrepository/myscoutee-base/server/go/common/redis"
	"github.com/fssrepository/myscoutee-base/server/go/domain/accounts/api"
	"github.com/fssrepository/myscoutee-base/server/go/domain/accounts/service"
	i18n "github.com/fssrepository/myscoutee-base/server/go/domain/localization/service"
	"github.com/fssrepository/myscoutee-base/server/go/domain/platform/config"
	platform "github.com/fssrepository/myscoutee-base/server/go/domain/platform/service"
	mt "github.com/fssrepository/myscoutee-base/server/go/internal/mongotest"
	"go.mongodb.org/mongo-driver/v2/bson"
	"go.mongodb.org/mongo-driver/v2/mongo"
)

func entryAuth(t *testing.T, f *mt.Fixture) *Auth {
	t.Helper()
	cache := i18n.Consumer(func(context.Context, string, string, string) (i18n.Bundle, error) {
		return i18n.Bundle{Lang: "en", Version: "1", Data: map[string]string{"account.login.region.unavailable": "Unavailable", "account.login.session.limit": "Limit"}}, nil
	})
	client := redis.New("127.0.0.1:0")
	if err := client.Close(); err != nil {
		t.Fatal(err)
	}
	return &Auth{db: bootstrap.Databases{Demo: f.DB, Real: f.DB, Redis: client}, config: &config.Runtime{DemoMCP: true}, limit: 2, labels: map[*mongo.Database]*i18n.Cache{f.DB: cache}}
}
func entryRequest(h http.Handler, method, path, body string, p *service.Principal) *httptest.ResponseRecorder {
	r := httptest.NewRequest(method, path, strings.NewReader(body))
	r.Header.Set("X-App-Session-Kind", "demo")
	r.Header.Set("X-Demo-User-Id", "member")
	r.Header.Set(api.SessionHeader, "session")
	if p != nil {
		r = service.WithDelegatedActor(r, p)
	}
	w := httptest.NewRecorder()
	h.ServeHTTP(w, r)
	return w
}
func entryUser() *service.Principal {
	return &service.Principal{AuthenticatedActor: api.AuthenticatedActor{UserID: "member"}, SessionID: "session", User: bson.M{"userId": "member", "name": "Éva", "profileStatus": "public", "status": "A"}}
}
func TestDemoListFiltersRoleAndFindsMembershipAfterLimit(t *testing.T) {
	t.Setenv("AUTH_REGION_SECURITY_ENABLED", "true")
	users := mt.Rows("users", bson.M{"userId": "empty"}, bson.M{"userId": "setup", "name": "New", "profileStatus": "onboarding"},
		bson.M{"userId": "member", "name": "Éva", "images": bson.A{" ", "avatar/large.webp"}, "locationCoordinates": bson.M{"latitude": 47.5, "longitude": 19.0}},
		bson.M{"userId": "admin-demo-test", "name": "Demo Admin"}, bson.M{"userId": "op", "name": "Operator", "operator": true},
		bson.M{"userId": "sub", "workspaceGroupId": "team", "accountUserId": "member", "name": "Profile"})
	for _, tc := range []struct{ role, id string }{{"admin", "admin-demo-test"}, {"operator", "op"}, {"member", "member"}} {
		t.Run(tc.role, func(t *testing.T) {
			f := mt.New(t, users, mt.Rows("countryPartitions", bson.M{"index": 0, "partitionKey": "hu"}))
			cfg := Config{Memberships: func(_ context.Context, _ *mongo.Database, keys map[ProfileKey]bool) (map[string][]string, error) {
				if !keys[ProfileKey{Account: tc.id}] || !keys[ProfileKey{Workspace: "team", Account: "member"}] {
					t.Fatal("workspace missed after limit")
				}
				return map[string][]string{"member": {"work"}}, nil
			}}
			mux := http.NewServeMux()
			if err := cfg.Register(t.Context(), mux, bootstrap.Databases{Demo: f.DB}); err != nil {
				t.Fatal(err)
			}
			w := entryRequest(mux, "GET", "/auth/demo-users?role="+tc.role+"&limit=1", "", nil)
			var got []struct {
				ID, AvatarURL    string
				LocationRequired bool
				BaseGroupTypes   []string
			}
			if err := json.Unmarshal(w.Body.Bytes(), &got); err != nil || w.Code != 200 || len(got) != 1 || got[0].ID != tc.id || got[0].LocationRequired {
				t.Fatal(w.Code, got, err)
			}
			if tc.role == "member" && (got[0].AvatarURL != "avatar/small.webp" || !slices.Equal(got[0].BaseGroupTypes, []string{"work"})) {
				t.Fatal(got)
			}
			if entryRequest(mux, "GET", "/auth/demo-users?limit=x", "", nil).Code != 400 {
				t.Fatal("invalid limit accepted")
			}
		})
	}
}
func TestLocationEligibilityBoundaries(t *testing.T) {
	for _, tc := range []struct {
		name, query        string
		gate               bool
		status             int
		eligible, required bool
		replies            []bson.D
	}{
		{"missing", "", true, 200, false, true, nil}, {"disabled", "", false, 200, true, false, nil},
		{"partial", "latitude=1", true, 400, false, false, nil}, {"range", "longitude=181&latitude=1", true, 400, false, false, nil}, {"nan", "longitude=NaN&latitude=1", true, 400, false, false, nil},
		{"outside", "longitude=20&latitude=45", true, 200, false, false, []bson.D{mt.Rows("countryPartitions")}},
		{"inside", "longitude=20&latitude=45", true, 200, true, false, []bson.D{mt.Rows("countryPartitions", bson.M{"index": 0, "partitionKey": "hu"})}},
		{"database error", "longitude=20&latitude=45", true, 500, false, false, []bson.D{mt.Failure()}},
	} {
		t.Run(tc.name, func(t *testing.T) {
			if tc.gate {
				t.Setenv("AUTH_REGION_SECURITY_ENABLED", "true")
			} else {
				t.Setenv("AUTH_REGION_SECURITY_ENABLED", "false")
			}
			f := mt.New(t, tc.replies...)
			mux := http.NewServeMux()
			entryAuth(t, f).Register(mux, nil)
			w := entryRequest(mux, "GET", "/auth/eligibility?"+tc.query, "", nil)
			if w.Code != tc.status || len(f.Commands) != len(tc.replies) {
				t.Fatal(w.Code, f.Commands)
			}
			if tc.status != 200 {
				return
			}
			var got map[string]any
			if err := json.Unmarshal(w.Body.Bytes(), &got); err != nil || got["eligible"] != tc.eligible || got["locationRequired"] != tc.required || got["securityGateEnabled"] != tc.gate {
				t.Fatal(got, err)
			}
			if tc.name == "outside" && got["message"] != "Unavailable" {
				t.Fatal(got)
			}
			if tc.name == "inside" {
				coords := f.Commands[0].Lookup("pipeline", "0", "$match", "geometry", "$geoIntersects", "$geometry", "coordinates").Array()
				if got["partitionKey"] != "hu" || coords.Index(0).Double() != 20 || coords.Index(1).Double() != 45 {
					t.Fatal(coords, got)
				}
			}
		})
	}
}
func TestSessionLoginAndLogoutHTTP(t *testing.T) {
	body := `{"attemptId":"attempt","provider":"demo"}`
	for _, tc := range []struct {
		name    string
		status  int
		outcome string
		replies []bson.D
	}{
		{"accepted", 200, "ACCEPTED", []bson.D{mt.Rows("audits"), mt.Written(1), mt.Value(nil), mt.Value(bson.M{"activeSessions": bson.A{bson.M{"sessionId": "session"}}}), mt.Written(1)}},
		{"blocked retry", 409, "BLOCKED_LIMIT", []bson.D{mt.Rows("audits", bson.M{"userId": "member", "sessionId": "session", "outcome": "BLOCKED_LIMIT"}), mt.Rows("states")}},
		{"attempt reused", 409, "", []bson.D{mt.Rows("audits", bson.M{"userId": "other", "sessionId": "session"})}},
		{"unavailable", 503, "", []bson.D{mt.Failure()}},
	} {
		t.Run(tc.name, func(t *testing.T) {
			f := mt.New(t, append([]bson.D{mt.Rows("settings"), mt.Rows("users", entryUser().User)}, tc.replies...)...)
			a := entryAuth(t, f)
			a.settings = map[*mongo.Database]*platform.Settings{f.DB: platform.NewSettings(t.Context(), f.DB, nil)}
			mux := http.NewServeMux()
			a.Register(mux, nil)
			w := entryRequest(mux, "POST", "/auth/session/login", body, nil)
			if w.Code != tc.status {
				t.Fatal(w.Code, w.Body, len(f.Commands))
			}
			if tc.outcome != "" {
				var got service.LoginResult
				if err := json.Unmarshal(w.Body.Bytes(), &got); err != nil || got.Outcome != tc.outcome || got.Session != nil || w.Header().Get("Cache-Control") != "no-store" || w.Header().Get("Pragma") != "no-cache" {
					t.Fatal(got, err)
				}
				if tc.status == 409 && (got.Message == nil || *got.Message != "Limit") {
					t.Fatal(got)
				}
			}
		})
	}
	f := mt.New(t, mt.Written(1), mt.Written(1))
	mux := http.NewServeMux()
	entryAuth(t, f).Register(mux, nil)
	for _, bad := range []string{body + " {}", body + strings.Repeat(" ", 16384)} {
		if w := entryRequest(mux, "POST", "/auth/session/login", bad, nil); w.Code != 400 || len(f.Commands) != 0 {
			t.Errorf("login %d, commands %d", w.Code, len(f.Commands))
		}
		if w := entryRequest(mux, "POST", "/auth/me/logout", bad, entryUser()); w.Code != 400 || len(f.Commands) != 0 {
			t.Fatalf("logout %d, commands %d", w.Code, len(f.Commands))
		}
	}
	if w := entryRequest(mux, "POST", "/auth/session/login", "{", nil); w.Code != 400 {
		t.Fatal(w.Code)
	}
	if w := entryRequest(mux, "POST", "/auth/me/logout", "{", entryUser()); w.Code != 400 {
		t.Fatal(w.Code)
	}
	w := entryRequest(mux, "POST", "/auth/me/logout", `{"userId":"other"}`, entryUser())
	if w.Code != 200 || !strings.Contains(w.Body.String(), `"submitted":true`) || f.Commands[1].Lookup("updates", "0", "q", "_id").StringValue() != "member" {
		t.Fatal(w.Code, w.Body, f.Commands)
	}
}
func TestProfileModeAndWorkspacePermission(t *testing.T) {
	for _, tc := range []struct {
		mode, id string
		status   int
	}{{"lite", "member", 200}, {"advanced", "member", 200}, {"other", "member", 400}, {"advanced", "other", 403}} {
		f := mt.New(t, mt.Written(1))
		a := entryAuth(t, f)
		mux := http.NewServeMux()
		a.Register(mux, nil)
		w := entryRequest(mux, "PATCH", "/auth/me/profile", `{"id":"`+tc.id+`","interfaceMode":"`+tc.mode+`"}`, entryUser())
		if w.Code != tc.status {
			t.Fatal(w.Code)
		}
		if tc.status == 200 {
			if f.Commands[0].Lookup("updates", "0", "u", "$set", "interfaceMode").StringValue() != tc.mode {
				t.Fatal(f.Commands)
			}
		} else if len(f.Commands) != 0 {
			t.Fatal("unauthorized edit")
		}
		a.Workspace = func(context.Context, service.Accounts, *service.Principal, *http.Request) int { return 403 }
		if entryRequest(mux, "GET", "/auth/me/profile-ext", "", entryUser()).Code != 403 {
			t.Fatal("workspace bypass")
		}
	}
}
func TestProfilePersistenceUsesOnlyOwnedFields(t *testing.T) {
	t.Setenv("AUTH_REGION_SECURITY_ENABLED", "true")
	for _, extended := range []bool{false, true} {
		user := entryUser()
		user.Email = " TEST@Example.org "
		f := mt.New(t, mt.Rows("users", bson.M{"n": 0}), mt.Rows("countryPartitions", bson.M{"index": 0, "partitionKey": "hu"}), mt.Value(bson.M{"userId": "member", "name": "Edited", "status": "A", "profileStatus": "public"}))
		a := entryAuth(t, f)
		mux := http.NewServeMux()
		a.RegisterProfileWrites(mux, nil)
		path := "/auth/me/profile"
		body := `{"id":"member","name":"Edited","images":["image"],"operator":true,"email":"other@example.org","devices":["bogus"],"locationCoordinates":{"latitude":47.0,"longitude":19.0}}`
		if extended {
			path += "-ext"
			body = `{"profile":` + body + `}`
		}
		w := entryRequest(mux, "POST", path, body, user)
		if w.Code != 200 || len(f.Commands) != 3 {
			t.Fatal(w.Code, w.Body, len(f.Commands))
		}
		fields := f.Commands[2].Lookup("update", "$set").Document()
		if fields.Lookup("email").StringValue() != "test@example.org" || fields.Lookup("operator").Boolean() || fields.Lookup("devices").Type != 0 || fields.Lookup("partitionKey").StringValue() != "hu" || fields.Lookup("images", "0").StringValue() != "image" {
			t.Fatal(fields)
		}
		if strings.Contains(w.Body.String(), "counterOverrides") || user.User["name"] != "Edited" {
			t.Fatal(w.Body)
		}
	}
}
func TestLocationSampleAndProfileConflict(t *testing.T) {
	t.Setenv("AUTH_REGION_SECURITY_ENABLED", "true")
	user := entryUser()
	user.Email = "member@example.org"
	f := mt.New(t, mt.Rows("users", bson.M{"n": 1}), mt.Rows("users", bson.M{"userId": "parent"}), mt.Rows("countryPartitions", bson.M{"index": 0, "partitionKey": "region"}), mt.Written(1), mt.Written(1))
	accounts := service.Accounts{Sessions: service.Sessions{DB: f.DB, Demo: true}}
	if _, status := profileFields(t.Context(), accounts, user, bson.M{}); status != 409 {
		t.Fatal(status)
	}
	user.User["accountUserId"] = "parent"
	r := httptest.NewRequest("GET", "/auth/me/profile-ext?latitude=1&longitude=2", nil)
	if status := loadedLocation(r, accounts, user); status != 0 || user.User["partitionKey"] != "region" {
		t.Fatal(status, user.User)
	}
	for i, id := range []string{"parent", "member"} {
		if f.Commands[3+i].Lookup("updates", "0", "q", "userId").StringValue() != id {
			t.Fatal(f.Commands[3+i])
		}
	}
}

func TestMemberRequestsRequireOneDocument(t *testing.T) {
	f := mt.New(t)
	a := entryAuth(t, f)
	mux := http.NewServeMux()
	a.Register(mux, nil)
	w := entryRequest(mux, "PATCH", "/auth/me/profile", `{"id":"member","interfaceMode":"lite"} {}`, entryUser())
	if w.Code != 400 || len(f.Commands) != 0 {
		t.Error(w.Code, len(f.Commands))
	}
	for _, body := range []string{"{", "{} {}"} {
		w := httptest.NewRecorder()
		Realtime(w, httptest.NewRequest("POST", "/auth/me/realtime/long-poll", strings.NewReader(body)), service.Accounts{}, entryUser())
		if w.Code != 400 || w.Body.Len() != 0 {
			t.Error(w.Code, w.Body)
		}
	}
}
