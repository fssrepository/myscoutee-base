package controller

import (
	"context"
	"crypto/rand"
	"crypto/rsa"
	"crypto/x509"
	"encoding/json"
	"encoding/pem"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/fssrepository/myscoutee-base/server/go/common/bootstrap"
	changes "github.com/fssrepository/myscoutee-base/server/go/common/config/mongo"
	"github.com/fssrepository/myscoutee-base/server/go/domain/accounts/security/firebase"
	"github.com/fssrepository/myscoutee-base/server/go/domain/accounts/service"
	i18n "github.com/fssrepository/myscoutee-base/server/go/domain/localization/service"
	notification "github.com/fssrepository/myscoutee-base/server/go/domain/notifications/api"
	mt "github.com/fssrepository/myscoutee-base/server/go/internal/mongotest"
	"go.mongodb.org/mongo-driver/v2/bson"
	"go.mongodb.org/mongo-driver/v2/mongo"
)

func TestAuthRuntimeAndVerifierCache(t *testing.T) {
	t.Setenv("FIREBASE_ENABLED", "true")
	t.Setenv("AUTH_MAX_ACTIVE_SESSIONS", "-1")
	path := filepath.Join(t.TempDir(), "service.json")
	t.Setenv("FIREBASE_SERVICE_ACCOUNT_PATH", path)
	cfg := mt.Rows("deploymentConfigurations")
	f := mt.New(t, cfg, cfg, cfg, cfg)
	demo := mt.New(t)
	db := bootstrap.Databases{Real: f.DB, Demo: demo.DB}
	if a, err := NewAuth(t.Context(), db, nil); err == nil || a != nil {
		t.Fatal("missing startup credentials")
	}
	key, err := rsa.GenerateKey(rand.Reader, 2048)
	if err != nil {
		t.Fatal(err)
	}
	der, err := x509.MarshalPKCS8PrivateKey(key)
	if err != nil {
		t.Fatal(err)
	}
	raw, err := json.Marshal(bson.M{"type": "service_account", "project_id": "local", "client_email": "auth@example.test", "private_key": string(pem.EncodeToMemory(&pem.Block{Type: "PRIVATE KEY", Bytes: der}))})
	if err != nil {
		t.Fatal(err)
	}
	if err = os.WriteFile(path, raw, 0600); err != nil {
		t.Fatal(err)
	}
	a, err := NewAuth(t.Context(), db, nil)
	if err != nil {
		t.Fatal(err)
	}
	if !a.FirebaseEnabled() || a.MCPRealm().Demo || len(a.RolePublishers()) != 2 {
		t.Fatal("realm selection")
	}
	if _, err := a.verifyToken(t.Context(), true, ""); err == nil {
		t.Fatal("demo project")
	}
	for i := range 3 {
		if i == 2 {
			a.verifier = &firebase.FirebaseVerifier{ProjectID: "other"}
		}
		previous := a.verifier
		if _, err := a.verifyToken(t.Context(), false, ""); err != firebase.ErrInvalidFirebaseToken || a.verifier.ProjectID != "local" || (a.verifier == previous) != (i == 1) {
			t.Fatal(i, err)
		}
	}
	local := entryAuth(t, f)
	if !local.MCPRealm().Demo || len(local.RolePublishers()) != 1 {
		t.Fatal("shared database publishers")
	}
}

func TestLoginResponseAndMeasurement(t *testing.T) {
	t.Setenv("MYSCOUTEE_CAMPAIGN_MEASUREMENT", "true")
	f := mt.New(t, mt.Failure())
	a := entryAuth(t, f)
	req := httptest.NewRequest("POST", "/auth/session/login", nil)
	w := httptest.NewRecorder()
	a.login(w, req)
	if w.Code != 400 {
		t.Fatal(w.Code)
	}
	for body, want := range map[string]int{"{}": 400, `{"attemptId":"valid"}`: 503} {
		if w := entryRequest(http.HandlerFunc(a.login), "POST", "/auth/session/login", body, nil); w.Code != want {
			t.Fatal(w.Code)
		}
	}
	for _, tc := range []struct {
		p     service.Principal
		event string
	}{
		{service.Principal{Admin: true}, ""}, {service.Principal{Operator: true}, ""},
		{service.Principal{NewAccount: true}, "new"}, {service.Principal{}, "returning"},
	} {
		w := httptest.NewRecorder()
		a.writeLogin(w, req, a.Select(req), &tc.p, 200, service.LoginResult{Accepted: true}, nil)
		if w.Code != 200 || w.Header().Get("X-MyScoutee-Account-Event") != tc.event {
			t.Fatal(w.Code, w.Header())
		}
	}
	for err, want := range map[error]int{service.ErrLoginID: 400, service.ErrInactive: 401} {
		w := httptest.NewRecorder()
		a.writeLogin(w, req, a.Select(req), entryUser(), 200, service.LoginResult{}, err)
		if w.Code != want {
			t.Fatal(err, w.Code)
		}
	}
}

func TestLoginAlertPropagation(t *testing.T) {
	f := mt.New(t, mt.Failure(), mt.Failure())
	a := entryAuth(t, f)
	req := httptest.NewRequest("POST", "/", nil)
	accounts := a.Select(req)
	if err := a.loginAlert(req, accounts, &service.Principal{})(t.Context(), "op", notification.NotificationIntent{}); err != nil || len(f.Commands) != 0 {
		t.Fatal(err)
	}
	for i := range 2 {
		if i == 1 {
			a.labels[f.DB] = i18n.Consumer(func(context.Context, string, string, string) (i18n.Bundle, error) {
				return i18n.Bundle{Lang: "en", Version: "1", Data: map[string]string{"title": "Sign-in", "body": "From {clientLabel}"}}, nil
			})
		}
		intent := notification.NotificationIntent{Type: "security-login", EntityType: "security", EntityID: "attempt", CreatedUser: "member", RecipientUserIDs: []string{"member"}, Payload: map[string]string{"notification_title_key": "title", "notification_message_key": "body", "clientLabel": "phone"}}
		if err := a.loginAlert(req, accounts, entryUser())(t.Context(), "op", intent); err == nil || len(f.Commands) != i+1 {
			t.Fatal(err, len(f.Commands))
		}
	}
}

func TestAccountRequestFailureBoundaries(t *testing.T) {
	f := mt.New(t, mt.Failure(), mt.Failure(), mt.Failure())
	a := entryAuth(t, f)
	mux := http.NewServeMux()
	a.Register(mux, func(context.Context, service.Accounts, *service.Principal, *http.Request, bson.M) error { return nil })
	if w := entryRequest(mux, "GET", "/auth/me/profile-ext", "", nil); w.Code != 503 {
		t.Fatal(w.Code)
	}
	if w := entryRequest(mux, "GET", "/auth/me", "", entryUser()); w.Code != 503 {
		t.Fatal(w.Code)
	}
	if w := entryRequest(mux, "POST", "/auth/me/logout", "", entryUser()); w.Code != 503 {
		t.Fatal(w.Code)
	}
	a.Workspace = func(context.Context, service.Accounts, *service.Principal, *http.Request) int { return 0 }
	if w := entryRequest(mux, "GET", "/auth/me/profile-ext", "", entryUser()); w.Code != 200 || !strings.Contains(w.Body.String(), "member") {
		t.Fatal(w.Code)
	}
	if w := entryRequest(mux, "GET", "/auth/me/profile-ext", "", &service.Principal{}); w.Code != 200 || w.Body.Len() != 0 {
		t.Fatal(w.Code)
	}
	r := httptest.NewRequest("POST", "/", nil)
	r.Body = nil
	w := httptest.NewRecorder()
	a.logout(w, r, a.Select(r), &service.Principal{})
	if !strings.Contains(w.Body.String(), `"submitted":false`) {
		t.Fatal(w.Body)
	}
	w = httptest.NewRecorder()
	Realtime(w, httptest.NewRequest("POST", "/", strings.NewReader("{}")), service.Accounts{}, &service.Principal{})
	if w.Body.Len() != 0 {
		t.Fatal(w.Body)
	}
}

func TestDeletionChecksAuthenticatedOwner(t *testing.T) {
	f := mt.New(t, mt.Failure(), mt.Failure())
	a := entryAuth(t, f)
	a.config.MemberUser = "member"
	mux := http.NewServeMux()
	a.RegisterLifecycle(mux, nil)
	for _, tc := range []struct {
		id   string
		p    *service.Principal
		want int
	}{
		{"", &service.Principal{}, 200}, {"member", entryUser(), 503}, {"other", entryUser(), 503},
	} {
		w := httptest.NewRecorder()
		r := httptest.NewRequest("POST", "/auth/me/delete", strings.NewReader(`{"userId":"`+tc.id+`"}`))
		mux.ServeHTTP(w, service.WithDelegatedActor(r, tc.p))
		if w.Code != tc.want {
			t.Fatal(w.Code)
		}
	}
	for _, cmd := range f.Commands {
		if cmd.Lookup("filter", "userId").StringValue() != "member" {
			t.Fatal("wrong owner")
		}
	}
}

func TestProfileCompletionExcludesOperatorAndDemo(t *testing.T) {
	t.Setenv("MYSCOUTEE_CAMPAIGN_MEASUREMENT", "true")
	for _, demo := range []bool{false, true} {
		f := mt.New(t, mt.Value(bson.M{"userId": "member", "profileStatus": "public", "operator": !demo}))
		a := entryAuth(t, f)
		a.config.MemberUser = "member"
		p := entryUser()
		p.User["profileStatus"] = "onboarding"
		mux := http.NewServeMux()
		a.RegisterProfileWrites(mux, nil)
		r := httptest.NewRequest("POST", "/auth/me/profile", strings.NewReader(`{"id":"member","profileStatus":"public"}`))
		if demo {
			r.Header.Set("X-App-Session-Kind", "demo")
		}
		w := httptest.NewRecorder()
		mux.ServeHTTP(w, service.WithDelegatedActor(r, p))
		if w.Code != 200 || w.Header().Get("X-MyScoutee-Account-Event") != "" {
			t.Fatal(w.Code, w.Header())
		}
	}
}

func TestRealOperatorPermission(t *testing.T) {
	t.Setenv("FIREBASE_ENABLED", "false")
	t.Setenv("AUTH_MAX_ACTIVE_SESSIONS", "1")
	f := mt.New(t, mt.Rows("deploymentConfigurations"), mt.Rows("settings"))
	auth, err := NewAuth(t.Context(), bootstrap.Databases{Real: f.DB, Demo: f.DB, Changes: map[*mongo.Database]*changes.Changes{f.DB: {}}}, nil)
	if err != nil {
		t.Fatal(err)
	}
	p := entryUser()
	p.Operator = true
	w := httptest.NewRecorder()
	auth.RequireOperator(func(w http.ResponseWriter, _ *http.Request, _ service.Accounts, _ *service.Principal) {
		w.WriteHeader(204)
	})(w, service.WithDelegatedActor(httptest.NewRequest("GET", "/", nil), p))
	if w.Code != 204 {
		t.Fatal(w.Code)
	}
}
