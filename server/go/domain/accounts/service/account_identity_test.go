package service

import (
	"crypto/sha256"
	"errors"
	"fmt"
	"net/http/httptest"
	"strings"
	"testing"

	"github.com/fssrepository/myscoutee-base/server/go/domain/accounts/api"
	"github.com/fssrepository/myscoutee-base/server/go/domain/accounts/document"
	"github.com/fssrepository/myscoutee-base/server/go/domain/platform/security/bootstrap"
	mt "github.com/fssrepository/myscoutee-base/server/go/internal/mongotest"
	"go.mongodb.org/mongo-driver/v2/bson"
)

func TestIdentifyAppSessionLoadsTheBoundProfile(t *testing.T) {
	state := mt.Rows(document.UserSessionStateCollection, document.UserSessionState{UserID: "member", ActiveSessions: []document.ActiveSession{{SessionID: "device", EmailVerified: true}}})
	user := loginRows(bson.M{"userId": "member", "email": "member@example.org", "name": "Ada", "images": bson.A{nil, 8, "avatar"}})
	for _, tc := range []struct {
		name, header     string
		replies          []bson.D
		inactive, failed bool
	}{
		{"active", "device", []bson.D{state, user}, false, false},
		{"without optional header", "", []bson.D{state, user}, false, false},
		{"different session", "other", []bson.D{state}, true, false},
		{"expired", "device", []bson.D{mt.Rows(document.UserSessionStateCollection)}, true, false},
		{"removed account", "device", []bson.D{state, loginRows(), loginRows()}, true, false},
		{"session lookup failed", "device", []bson.D{mt.Failure()}, false, true},
		{"account lookup failed", "device", []bson.D{state, mt.Failure()}, false, true},
	} {
		t.Run(tc.name, func(t *testing.T) {
			a, writes := loginFixture(t, nil, append([]bson.D{mt.Written(1)}, tc.replies...)...)
			session, err := a.issue(t.Context(), Login{UserID: "member", SessionID: "device", EmailVerified: true})
			if err != nil {
				t.Fatal(err)
			}
			r := httptest.NewRequest("GET", "/auth/me", nil)
			r.Header.Set("Authorization", "Bearer "+session.AccessToken)
			r.Header.Set(api.SessionHeader, tc.header)
			p, err := a.Identify(r)
			if tc.failed || tc.inactive {
				if p != nil || err == nil || errors.Is(err, ErrInactive) != tc.inactive {
					t.Fatalf("identified %t, error %v", p != nil, err)
				}
				return
			}
			if err != nil || p == nil || p.SessionID != "device" || p.UserID != "member" || !p.Verified || !p.AccountCredential || len(*writes) != 0 {
				t.Fatalf("identity: %t, %v", p != nil, err)
			}
			profile := p.SessionProfile()
			if profile.ImageURL == nil || *profile.ImageURL != "avatar" {
				t.Error("non-image profile entry was selected")
			}
		})
	}
}

func TestIdentifyDemoSocketAndConfiguredMember(t *testing.T) {
	member := loginRows(bson.M{"userId": "member", "email": "member@example.org"})
	state := mt.Rows(document.UserSessionStateCollection, document.UserSessionState{UserID: "member", ActiveSessions: []document.ActiveSession{{SessionID: "session"}}})
	for _, tc := range []struct {
		name, path, actor, header string
		demo                      bool
		replies                   []bson.D
		inactive, failed          bool
	}{
		{"demo socket", "/activities/chats/ws?userId=member&sessionId=session", "", "", true, []bson.D{member, state}, false, false},
		{"demo headers", "/activities/chats/ws?userId=other&sessionId=other", "member", "session", true, []bson.D{member, state}, false, false},
		{"demo regular request", "/auth/me", "member", "session", true, []bson.D{member, state}, false, false},
		{"inactive demo", "/auth/me", "member", "old", true, []bson.D{member, state}, true, false},
		{"demo lookup failure", "/auth/me", "member", "session", true, []bson.D{mt.Failure()}, false, true},
		{"session read failure", "/auth/me", "member", "session", true, []bson.D{member, mt.Failure()}, false, true},
		{"configured member", "/auth/me", "", "session", false, []bson.D{member, state}, false, false},
		{"member legacy id", "/auth/me", "", "session", false, []bson.D{loginRows(), member, state}, false, false},
		{"member query", "/auth/me?userId=member", "", "session", false, []bson.D{member, state}, false, false},
		{"member lookup failed", "/auth/me", "", "session", false, []bson.D{mt.Failure()}, false, true},
	} {
		t.Run(tc.name, func(t *testing.T) {
			a, _ := loginFixture(t, nil, tc.replies...)
			a.Demo = tc.demo
			a.Config.StartupFirebase = false
			a.Config.MemberUser = "Member@Example.org"
			r := httptest.NewRequest("GET", tc.path, nil)
			r.Header.Set("X-Demo-User-Id", tc.actor)
			r.Header.Set(api.SessionHeader, tc.header)
			p, err := a.Identify(r)
			if tc.inactive || tc.failed {
				if p != nil || err == nil || errors.Is(err, ErrInactive) != tc.inactive {
					t.Fatalf("identified %t, error %v", p != nil, err)
				}
				return
			}
			if err != nil || p == nil || p.UserID != "member" || p.SessionID != "session" || p.AccountCredential || p.Email != "member@example.org" {
				t.Fatalf("identified %t, error %v", p != nil, err)
			}
		})
	}
	a, _ := loginFixture(t, nil)
	for _, header := range []string{"", "Bearer ", "Bearer invalid"} {
		r := httptest.NewRequest("GET", "/auth/me?userId=member", nil)
		r.Header.Set("Authorization", header)
		if p, err := a.Identify(r); p != nil || !errors.Is(err, ErrInactive) {
			t.Fatalf("missing credential: %v", err)
		}
	}
	if row, err := a.FindUser(t.Context(), "  "); row != nil || err != nil {
		t.Fatal("empty user lookup reached storage")
	}
	a.Config.MemberUser = "Owner@Example.org"
	operator := a.principal(bson.M{"operator": true}, "id", "")
	if operator.Email != "owner@example.org" || operator.AlertPath() != "/operator" {
		t.Fatal("operator fallback lost its configured identity")
	}
}
func TestLoginOperatorUsesConfiguredAccountOverSecureTransport(t *testing.T) {
	const operator = "operator-0123456789abcdef01234567@deployment.invalid"
	const password = "local test fixture"
	existing := bson.M{"_id": "saved", "userId": "op", "email": operator, "deletedAtIso": "2026-03-01T10:00:00Z"}
	restored := bson.M{"_id": "saved", "userId": "op", "email": operator, "name": "Operator", "initials": "O", "profileStatus": "public",
		"operator": true, "hostTier": "Operator", "statusText": "Operator workspace", "status": "A"}
	for _, tc := range []struct {
		name    string
		replies []bson.D
		writes  int
	}{
		{"first login", []bson.D{loginRows(), loginRows(), loginRows(), mt.Written(1)}, 1},
		{"restore configured operator", []bson.D{loginRows(existing), mt.Value(restored)}, 1},
		{"current profile", []bson.D{loginRows(restored)}, 0},
	} {
		t.Run(tc.name, func(t *testing.T) {
			a, writes := loginFixture(t, nil, tc.replies...)
			a.Config.OperatorUser = operator
			a.Config.BootstrapEmail = operator
			a.Config.PasswordSHA256 = fmt.Sprintf("%x", sha256.Sum256([]byte(password)))
			a.Passwords = &bootstrap.Bootstrap{Config: a.Config}
			request := httptest.NewRequest("POST", "https://example.test/auth/session/login", nil)
			input := LoginRequest{AttemptID: "op-login", Provider: "google", Email: new(operator), Password: new(password)}
			p, status, err := a.LoginProof(request, input)
			if err != nil || status != 200 || p == nil || !p.AccountCredential || !p.Operator || p.Verified || p.Provider != "password" ||
				p.User["profileStatus"] != "public" || len(*writes) != tc.writes {
				t.Fatalf("operator login: %d, writes %d, %v", status, len(*writes), err)
			}
			if tc.name == "restore configured operator" {
				update := (*writes)[0].Lookup("update").Document()
				if update.Lookup("$unset", "deletedAtIso").Type == 0 || update.Lookup("$set", "name").StringValue() != "Operator" || update.Lookup("$set", "initials").StringValue() == "" {
					t.Errorf("restored fields: %v", update)
				}
			}
		})
	}
	a, writes := loginFixture(t, nil, loginRows(bson.M{"userId": "member", "email": "member@example.org"}))
	a.Passwords = &bootstrap.Bootstrap{Config: a.Config}
	req := httptest.NewRequest("POST", "https://example.test/auth/session/login", nil)
	input := LoginRequest{AttemptID: "attempt", Email: new("member@example.org"), Password: new(password)}
	if p, code, err := a.LoginProof(req, input); code != 404 || err != nil || p != nil {
		t.Fatalf("unconfigured credentials: %d, %v", code, err)
	}
	if p, err := a.verifiedUser(t.Context(), "member@example.org", nil); p != nil || err != nil || len(*writes) != 0 {
		t.Fatal("password login changed a member account")
	}
}

func TestDemoLoginKeepsProviderAndRoutesRolesToDemo(t *testing.T) {
	a, writes := loginFixture(t, nil, loginRows(bson.M{"userId": "member", "initials": "M"}))
	a.Demo = true
	r := httptest.NewRequest("POST", "/auth/session/login", nil)
	r.Header.Set("X-Demo-User-Id", "member")
	p, code, err := a.LoginProof(r, LoginRequest{AttemptID: "attempt", Provider: " GOOGLE "})
	if code != 200 || err != nil || p == nil || p.Provider != "google" || !strings.HasSuffix(p.Email, "@myscoutee.local") ||
		p.SessionProfile().Initials != "M" || p.AccountCredential || len(*writes) != 0 {
		t.Fatalf("demo login: %d, %v", code, err)
	}
	roles := a.Roles()
	if !roles.Outbox.Demo || roles.Outbox.DB != a.DB || roles.Config != a.Config || roles.Settings != a.Settings {
		t.Fatal("role publisher lost the demo account context")
	}
}
func TestLoginOperatorAlsoConfiguredAsAdminKeepsBothRoles(t *testing.T) {
	const email = "admin@example.org"
	a, writes := loginFixture(t, nil, loginRows(), loginRows(), loginRows(), mt.Written(1))
	a.Config.OperatorUser = email
	p, err := a.verifiedUser(t.Context(), email, nil)
	if err != nil || p == nil || !p.Admin || !p.Operator || p.AlertPath() != "/operator" || p.User["operator"] != true || len(*writes) != 1 {
		t.Fatalf("combined operator and administrator: writes %d, error %v", len(*writes), err)
	}
}
func TestAccountInitialsUseTheEmailLocalPart(t *testing.T) {
	for input, want := range map[string]string{
		"": "U", "...@example.org": "U", "a@example.org": "A", "alice@example.org": "AL", "alice-smith@example.org": "AS",
	} {
		if got := accountInitials(input); got != want {
			t.Errorf("%q: got %q, want %q", input, got, want)
		}
	}
}

func TestDemoSessionDoesNotConsumeAnApplicationCredential(t *testing.T) {
	ctx := t.Context()
	f := mt.New(t, mt.Written(1))
	app, err := (Sessions{DB: f.DB}).issue(ctx, Login{UserID: "member", SessionID: "device"})
	if err != nil {
		t.Fatal(err)
	}
	if got, err := (Sessions{Demo: true}).Authenticate(ctx, app.AccessToken); err != nil || got != nil {
		t.Fatal("demo accepted an application credential")
	}
}
