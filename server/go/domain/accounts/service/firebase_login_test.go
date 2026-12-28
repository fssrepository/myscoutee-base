package service

import (
	"context"
	"errors"
	"net/http/httptest"
	"slices"
	"strings"
	"testing"

	"github.com/fssrepository/myscoutee-base/server/go/domain/accounts/security/firebase"
	"github.com/fssrepository/myscoutee-base/server/go/domain/platform/config"
	platform "github.com/fssrepository/myscoutee-base/server/go/domain/platform/service"
	"github.com/fssrepository/myscoutee-base/server/go/internal/mongotest"
	"go.mongodb.org/mongo-driver/v2/bson"
)

func loginRows(rows ...any) bson.D {
	return mongotest.Rows("users", rows...)
}

func loginFixture(t *testing.T, credential *firebase.FirebaseCredential, replies ...bson.D) (Accounts, *[]bson.Raw) {
	t.Helper()
	settings := loginRows(bson.M{"adminEmails": bson.A{"admin@example.org"}, "adminAccessEnabled": true})
	fixture := mongotest.Capture(t, []string{"insert", "findAndModify"}, append([]bson.D{settings}, replies...)...)
	db := fixture.DB
	accounts := Accounts{Sessions: Sessions{DB: db}, Settings: platform.NewSettings(t.Context(), db, nil), Config: &config.Runtime{StartupFirebase: true, OperatorUser: "operator@example.org"}}
	accounts.VerifyToken = func(_ context.Context, demo bool, token string) (*firebase.FirebaseCredential, error) {
		if demo || token != "test-token" {
			return nil, errors.New("not verified")
		}
		return credential, nil
	}
	return accounts, &fixture.Commands
}

func firebaseLogin(a Accounts) (*Principal, int, error) {
	req := httptest.NewRequest("POST", "/auth/login", nil)
	req.Header.Set("Authorization", "Bearer test-token")
	return a.LoginProof(req, LoginRequest{AttemptID: "attempt", Provider: "untrusted"})
}

func TestFirstFirebaseLoginCreatesAnOnboardingProfile(t *testing.T) {
	for _, tc := range []struct{ name, provider, field string }{{"email", "firebase", ""}, {"google", "google", "googleId"}, {"facebook", "facebook", "facebookId"}} {
		t.Run(tc.name, func(t *testing.T) {
			cred := &firebase.FirebaseCredential{Email: "Member@Example.org", UID: "user", Name: "Ada Test", EmailVerified: true}
			replies := []bson.D{loginRows(), loginRows(), loginRows(), loginRows()}
			if tc.field != "" {
				cred.Firebase.Identities = map[string]any{tc.provider + ".com": []any{"external"}}
				replies = append(replies, loginRows())
			}
			replies = append(replies, bson.D{{Key: "ok", Value: 1}, {Key: "n", Value: 1}})
			a, writes := loginFixture(t, cred, replies...)
			p, status, err := firebaseLogin(a)
			if status != 200 || err != nil || p == nil || !p.NewAccount || !p.Verified || !p.AccountCredential || p.Provider != tc.provider {
				t.Fatalf("login: %d %v", status, err)
			}
			if p.Admin || p.Operator || p.AlertPath() != "/game" || !slices.Equal(p.Authorities, []string{"U"}) {
				t.Fatal("unexpected privileges")
			}
			if len(*writes) != 1 {
				t.Fatalf("expected one insert, got %d writes", len(*writes))
			}
			row := (*writes)[0].Lookup("documents").Array().Index(0).Document()
			if row.Lookup("profileStatus").StringValue() != "onboarding" || row.Lookup("profileFormVersion").AsInt64() != 0 || row.Lookup("firebaseUid").StringValue() != "user" || row.Lookup("userId").StringValue() != p.UserID {
				t.Error("wrong initial profile")
			}
			if tc.field != "" && row.Lookup(tc.field).StringValue() != "external" {
				t.Error("provider identity lost")
			}
			profile := p.SessionProfile()
			if profile.Email != "member@example.org" || profile.Name != "Ada Test" || profile.Initials != "AT" || profile.ID != stableID(profile.Email) {
				t.Fatal("inconsistent session profile")
			}
		})
	}
}

func TestFirebaseAccountLookupAndConflict(t *testing.T) {
	cred := &firebase.FirebaseCredential{Email: "member@example.org", UID: "existing"}
	row := bson.M{"_id": "saved", "userId": "member", "email": cred.Email, "firebaseUid": cred.UID, "profileStatus": "public", "name": "Éva", "images": bson.A{"", "portrait"}}
	a, writes := loginFixture(t, cred, loginRows(row), loginRows(row))
	p, status, err := firebaseLogin(a)
	if err != nil || status != 200 || p.NewAccount || p.UserID != "member" || p.User["profileStatus"] != "public" || len(*writes) != 0 {
		t.Fatal(status, err)
	}
	profile := p.SessionProfile()
	if profile.Initials != "É" || profile.ImageURL == nil || *profile.ImageURL != "portrait" {
		t.Fatal("missing session details")
	}
	a, writes = loginFixture(t, cred, loginRows(row), loginRows(bson.M{"userId": "different"}))
	if p, status, err = firebaseLogin(a); status != 401 || err != nil || p != nil || len(*writes) != 0 {
		t.Fatal("conflicting accounts linked")
	}
	a, writes = loginFixture(t, cred, bson.D{{Key: "ok", Value: 0}, {Key: "errmsg", Value: "offline"}})
	if p, status, err = firebaseLogin(a); status != 503 || err == nil || p != nil || len(*writes) != 0 {
		t.Fatal("storage failure treated as a new member")
	}
}

func TestLoginProofRejectsIncompleteInputBeforePersistence(t *testing.T) {
	a := Accounts{Config: &config.Runtime{StartupFirebase: true}}
	for _, tc := range []struct {
		name string
		req  LoginRequest
		want int
	}{
		{"no attempt", LoginRequest{}, 400},
		{"long provider", LoginRequest{AttemptID: "a", Provider: strings.Repeat("x", 33)}, 400},
		{"long password", LoginRequest{AttemptID: "a", Password: new(strings.Repeat("x", 513))}, 400},
		{"long email", LoginRequest{AttemptID: "a", Email: new(strings.Repeat("x", 255))}, 400},
		{"no domain separator", LoginRequest{AttemptID: "a", Email: new("member")}, 400},
		{"no email name", LoginRequest{AttemptID: "a", Email: new("@example.org")}, 400},
		{"empty domain", LoginRequest{AttemptID: "a", Email: new("member@")}, 400},
		{"long attempt", LoginRequest{AttemptID: strings.Repeat("x", 129)}, 400},
		{"malformed email", LoginRequest{AttemptID: "a", Email: new("a@b@c")}, 400},
		{"insecure password", LoginRequest{AttemptID: "a", Email: new("member@example.org"), Password: new("secret")}, 426},
		{"missing verification", LoginRequest{AttemptID: "a"}, 401},
	} {
		t.Run(tc.name, func(t *testing.T) {
			p, status, err := a.LoginProof(httptest.NewRequest("POST", "/auth/login", nil), tc.req)
			if status != tc.want || p != nil || err != nil {
				t.Fatalf("status %d, error %v", status, err)
			}
			if strings.Contains(tc.req.String(), "secret") {
				t.Error("login details visible")
			}
		})
	}
	a.Demo = true
	for _, tc := range []struct {
		req  LoginRequest
		want int
	}{{LoginRequest{AttemptID: "a", Password: new("password")}, 400}, {LoginRequest{AttemptID: "a"}, 401}} {
		if p, status, err := a.LoginProof(httptest.NewRequest("POST", "/auth/login", nil), tc.req); err != nil || p != nil || status != tc.want {
			t.Fatal(status, err)
		}
	}
}

func TestLoginUsesConfiguredRolesAndDoesNotTrustClientProvider(t *testing.T) {
	a, _ := loginFixture(t, nil)
	for _, tc := range []struct {
		email, path string
		roles       []string
	}{
		{"admin@example.org", "/admin", []string{"A"}}, {"operator@example.org", "/operator", []string{"U", "O"}}, {"member@example.org", "/game", []string{"U"}},
	} {
		p := a.principal(nil, "member", tc.email)
		if p.AlertPath() != tc.path || !slices.Equal(p.Authorities, tc.roles) {
			t.Error(tc.email)
		}
	}
	if p, status, err := firebaseLogin(a); p != nil || status != 401 || err != nil {
		t.Fatal(status, err)
	}
	a, _ = loginFixture(t, nil, loginRows(bson.M{"userId": "member", "email": "member@example.org"}))
	a.Demo = true
	req := httptest.NewRequest("POST", "/auth/login", nil)
	req.Header.Set("X-Demo-User-Id", "member")
	p, status, err := a.LoginProof(req, LoginRequest{AttemptID: "a", Provider: "untrusted"})
	if err != nil || status != 200 || p.Provider != "unknown" || p.Verified || p.AccountCredential {
		t.Fatal(status, err)
	}
}
func TestFirebaseLoginReconcilesConcurrentRegistration(t *testing.T) {
	cred := &firebase.FirebaseCredential{Email: "member@example.org", UID: "user"}
	empty := loginRows()
	duplicate := bson.D{{Key: "ok", Value: 0}, {Key: "code", Value: 11000}, {Key: "errmsg", Value: "duplicate key"}}
	winner := bson.M{"_id": "saved", "userId": stableID(cred.Email), "email": cred.Email, "firebaseUid": cred.UID, "profileStatus": "onboarding"}
	for _, tc := range []struct {
		name           string
		replies        []bson.D
		status, writes int
	}{
		{"identity read failed", []bson.D{empty, mongotest.Failure()}, 503, 0},
		{"stable id read failed", []bson.D{empty, empty, mongotest.Failure()}, 503, 0},
		{"create failed", []bson.D{empty, empty, empty, empty, mongotest.Failure()}, 503, 1},
		{"another registration won", []bson.D{empty, empty, empty, empty, duplicate, loginRows(winner)}, 200, 1},
		{"winner read failed", []bson.D{empty, empty, empty, empty, duplicate, mongotest.Failure()}, 503, 1},
		{"winner disappeared", []bson.D{empty, empty, empty, empty, duplicate, empty, empty}, 401, 1},
	} {
		t.Run(tc.name, func(t *testing.T) {
			a, writes := loginFixture(t, cred, tc.replies...)
			p, code, err := firebaseLogin(a)
			if code != tc.status || (err != nil) != (code == 503) || len(*writes) != tc.writes {
				t.Fatalf("status %d, writes %d, %v", code, len(*writes), err)
			}
			if code == 200 {
				if p == nil || p.NewAccount || p.User["_id"] != "saved" || p.User["profileStatus"] != "onboarding" {
					t.Error("did not return existing onboarding account")
				}
			} else if p != nil {
				t.Error("failed registration returned a principal")
			}
		})
	}
}

func TestFirebaseLoginUpdatesKnownProviderInPlace(t *testing.T) {
	cred := &firebase.FirebaseCredential{Email: "new@example.org", UID: "current", EmailVerified: true}
	cred.Firebase.Identities = map[string]any{"google.com": []any{"external"}}
	existing := bson.M{"_id": "saved", "userId": "member", "email": "old@example.org", "googleId": "external", "profileStatus": "public"}
	updated := bson.M{"_id": "saved", "userId": "member", "email": cred.Email, "googleId": "external", "profileStatus": "public", "firebaseUid": cred.UID}
	for _, fail := range []bool{false, true} {
		reply := mongotest.Value(updated)
		if fail {
			reply = mongotest.Failure()
		}
		a, writes := loginFixture(t, cred, loginRows(), loginRows(existing), reply)
		p, code, err := firebaseLogin(a)
		if len(*writes) != 1 {
			t.Fatalf("writes: %d", len(*writes))
		}
		cmd := (*writes)[0]
		set := cmd.Lookup("update", "$set").Document()
		if cmd.Lookup("query", "_id").StringValue() != "saved" || set.Lookup("email").StringValue() != cred.Email ||
			set.Lookup("firebaseUid").StringValue() != cred.UID || set.Lookup("profileStatus").Type != 0 {
			t.Errorf("profile update: %v", set)
		}
		if fail {
			if code != 503 || p != nil || err == nil {
				t.Fatalf("failed update: %d, %v", code, err)
			}
		} else if err != nil || code != 200 || p.UserID != "member" || p.Provider != "google" || !p.Verified || p.User["profileStatus"] != "public" {
			t.Fatalf("known provider: %d, %v", code, err)
		}
	}
}

func TestFirebaseConfiguredAdminUsesExistingAccountOrRoleOnly(t *testing.T) {
	cred := &firebase.FirebaseCredential{Email: "admin@example.org", UID: "administrator"}
	existing := bson.M{"_id": "admin", "userId": cred.Email, "email": cred.Email, "firebaseUid": cred.UID}
	for _, tc := range []struct {
		name    string
		replies []bson.D
		status  int
	}{
		{"found by id", []bson.D{loginRows(existing), loginRows(existing)}, 200},
		{"no profile", []bson.D{loginRows(), loginRows(), loginRows(), loginRows(), loginRows(), loginRows()}, 200},
		{"storage error", []bson.D{mongotest.Failure()}, 503},
	} {
		t.Run(tc.name, func(t *testing.T) {
			a, writes := loginFixture(t, cred, tc.replies...)
			p, status, err := firebaseLogin(a)
			if status != tc.status || (err != nil) != (status == 503) || len(*writes) != 0 {
				t.Fatalf("status %d, writes %d, %v", status, len(*writes), err)
			}
			if status == 200 && (!p.Admin || p.Operator || p.AlertPath() != "/admin" || (p.User == nil) != (tc.name == "no profile")) {
				t.Error("unexpected admin routing or profile")
			}
		})
	}
}

func TestLoginRealmAndVerificationErrors(t *testing.T) {
	a, writes := loginFixture(t, nil)
	for _, token := range []string{"", "unverified"} {
		r := httptest.NewRequest("POST", "/auth/login", nil)
		if token != "" {
			r.Header.Set("Authorization", "Bearer "+token)
		}
		if p, code, err := a.LoginProof(r, LoginRequest{AttemptID: "attempt"}); p != nil || code != 401 || err != nil {
			t.Fatalf("token verification returned %d, %v", code, err)
		}
	}
	a.Config.StartupFirebase = false
	if p, code, err := firebaseLogin(a); p != nil || code != 401 || err != nil || len(*writes) != 0 {
		t.Fatalf("disabled provider: %d, %v", code, err)
	}
	a, _ = loginFixture(t, nil, mongotest.Failure())
	a.Demo = true
	r := httptest.NewRequest("POST", "/auth/login", nil)
	r.Header.Set("X-Demo-User-Id", "member")
	if p, code, err := a.LoginProof(r, LoginRequest{AttemptID: "attempt", Provider: "demo"}); p != nil || code != 503 || err == nil {
		t.Fatalf("demo read error: %d, %v", code, err)
	}
}
func TestFirebaseRegistrationUsesVerifiedIdentityAndConfiguredRole(t *testing.T) {
	for _, tc := range []struct {
		name, email, resolved, status, provider string
		operator                                bool
	}{
		{"provider omitted email", "", "facebook-uid-1@firebase.local", "onboarding", "facebook", false},
		{"operator", "Operator@Example.org", "operator@example.org", "public", "firebase", true},
	} {
		t.Run(tc.name, func(t *testing.T) {
			c := &firebase.FirebaseCredential{Email: tc.email, UID: "facebook-uid-1", Name: "Account Holder"}
			replies := []bson.D{loginRows(), loginRows(), loginRows(), loginRows()}
			if tc.provider == "facebook" {
				c.Firebase.Identities = map[string]any{"facebook.com": []any{"facebook-provider-1"}}
				replies = append(replies, loginRows())
			}
			a, writes := loginFixture(t, c, append(replies, mongotest.Written(1))...)
			p, code, err := firebaseLogin(a)
			if err != nil || code != 200 || p == nil || p.Email != tc.resolved || p.UserID != stableID(tc.resolved) ||
				p.Provider != tc.provider || p.Operator != tc.operator || p.User["profileStatus"] != tc.status || len(*writes) != 1 {
				t.Fatalf("login: %d, writes %d, error %v", code, len(*writes), err)
			}
			if p.Verified || p.Admin || slices.Contains(p.Authorities, "O") != tc.operator || !slices.Contains(p.Authorities, "U") {
				t.Error("wrong role or verification state")
			}
		})
	}
}

func TestFirebaseLinkedGoogleAndFacebookRetainOneProfile(t *testing.T) {
	c := &firebase.FirebaseCredential{UID: "linked", Email: "person@example.org"}
	c.Firebase.Identities = map[string]any{"facebook.com": []any{"facebook-subject"}}
	existing := bson.M{"_id": "saved", "userId": "member", "email": c.Email, "firebaseUid": c.UID, "googleId": "google-subject"}
	updated := bson.M{"_id": "saved", "userId": "member", "email": c.Email, "firebaseUid": c.UID, "googleId": "google-subject", "facebookId": "facebook-subject"}
	a, writes := loginFixture(t, c, loginRows(existing), loginRows(), loginRows(existing), mongotest.Value(updated))
	p, code, err := firebaseLogin(a)
	if code != 200 || err != nil || p == nil || p.UserID != "member" || p.Provider != "facebook" || len(*writes) != 1 {
		t.Fatalf("login: %d, updates %d, error %v", code, len(*writes), err)
	}
	set := (*writes)[0].Lookup("update", "$set").Document()
	if set.Lookup("facebookId").StringValue() != "facebook-subject" || set.Lookup("googleId").Type != 0 || set.Lookup("userId").Type != 0 {
		t.Errorf("link overwrote existing identity: %v", set)
	}
}
