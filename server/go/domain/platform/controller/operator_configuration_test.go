package controller

import (
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/fssrepository/myscoutee-base/server/go/common/bootstrap"
	account "github.com/fssrepository/myscoutee-base/server/go/domain/accounts/service"
	"github.com/fssrepository/myscoutee-base/server/go/domain/platform/service"
	"github.com/fssrepository/myscoutee-base/server/go/internal/accounttest"
	mt "github.com/fssrepository/myscoutee-base/server/go/internal/mongotest"
	"go.mongodb.org/mongo-driver/v2/bson"
)

func configuredDeployment(t *testing.T) bson.M {
	t.Helper()
	key := filepath.Join(t.TempDir(), "master")
	if err := os.WriteFile(key, []byte(strings.Repeat("12", 32)), 0600); err != nil {
		t.Fatal(err)
	}
	t.Setenv("OPERATOR_CONFIGURATION_MASTER_KEY_PATH", key)
	row := deploymentRow()
	f := row["firebase"].(bson.M)
	for _, kind := range []string{"authentication", "messaging"} {
		env, err := (service.DeploymentSecrets{}).Encrypt("firebase-"+kind+"-credential", "private fixture")
		if err != nil {
			t.Fatal(err)
		}
		f[kind+"CredentialEnvelope"] = env
	}
	return row
}

func TestDeploymentLandingEntry(t *testing.T) {
	for _, tc := range []struct {
		header   string
		selected bool
	}{
		{"", false}, {"{", false}, {`{"defaultWorkspaceType":"work","availableWorkspaceTypes":["dating"]}`, false},
		{`{"defaultWorkspaceType":"work","availableWorkspaceTypes":["work"],"apps":{"private":{}}}`, true},
	} {
		db := mt.New(t, mt.Rows("deploymentConfigurations", deploymentRow()))
		mux := http.NewServeMux()
		if err := (Config{}).Register(t.Context(), mux, bootstrap.Databases{Real: db.DB}); err != nil {
			t.Fatal(err)
		}
		req := httptest.NewRequest("GET", "/deployment/configuration", nil)
		req.Header.Set("X-MyScoutee-Landing", tc.header)
		w := httptest.NewRecorder()
		mux.ServeHTTP(w, req)
		body := w.Body.String()
		if w.Code != 200 || w.Header().Get("Cache-Control") != "no-store" || w.Header().Get("Vary") != "User-Agent" || strings.Contains(body, "private") || strings.Contains(body, `"defaultWorkspaceType":"work"`) != tc.selected || strings.Contains(body, `"availableWorkspaceTypes":["work"]`) != tc.selected {
			t.Fatal(tc, w.Code, body)
		}
	}
}

func TestDeploymentHTTPSeparatesDemoAndRealConfiguration(t *testing.T) {
	row := configuredDeployment(t)
	row["payment"] = bson.M{"providerId": "live"}
	inactive := deploymentRow()
	inactive["firebase"].(bson.M)["active"] = false
	real := mt.New(t, mt.Rows("deploymentConfigurations", row), mt.Rows("deploymentConfigurations", row), mt.Rows("deploymentConfigurations", inactive), mt.Rows("deploymentConfigurations", deploymentRow()), mt.Failure())
	demo := mt.New(t, mt.Rows("deploymentConfigurations", row))
	mux := http.NewServeMux()
	calls := 0
	c := Config{DemoProvider: func(context.Context) (any, int) { calls++; return "simulated", 200 }}
	if err := c.Register(t.Context(), mux, bootstrap.Databases{Demo: demo.DB, Real: real.DB}); err != nil {
		t.Fatal(err)
	}
	for _, tc := range []struct {
		path   string
		status int
		want   string
	}{
		{"?sessionKind=demo", 200, `"paymentProviderId":"simulated"`},
		{"", 200, `"paymentProviderId":"live"`},
		{"/firebase-config?sessionKind=demo", 204, ""},
		{"/firebase-config", 200, `"appId":"test"`},
		{"/firebase-config", 204, ""},
		{"/firebase-config", 503, ""},
		{"", 503, ""},
	} {
		w := httptest.NewRecorder()
		mux.ServeHTTP(w, httptest.NewRequest("GET", "/deployment/configuration"+tc.path, nil))
		body := w.Body.String()
		if w.Code != tc.status || !strings.Contains(body, tc.want) || strings.Contains(body, "ciphertext") || strings.Contains(body, "private fixture") {
			t.Fatalf("path %s status %d or unsafe response", tc.path, w.Code)
		}
		if strings.HasPrefix(tc.path, "/firebase") && (w.Header().Get("Cache-Control") != "no-store" || w.Header().Get("Pragma") != "no-cache") {
			t.Fatal("cacheable client configuration")
		}
	}
	if calls != 1 || len(demo.Commands) != 1 {
		t.Fatal("unexpected demo lookup")
	}
}

func TestOperatorConfigUpdatePreservesCredentialsAndChecksVersion(t *testing.T) {
	row := configuredDeployment(t)
	settings := bson.M{"adminEmails": bson.A{"admin@example.org"}}
	const update = `{"adminEmails":["Admin@example.org","admin@example.org"],"socialLinks":[],"branding":{"productName":"New project","logoUrl":"assets/logo/heart.webp"},"privacyContact":{"dataControllerName":"Example","privacyContactEmail":"Privacy@example.org"},"integration":{"publicBaseUrl":"https://example.org/api/integrations/v1/"}}`
	for _, tc := range []struct {
		name   string
		reply  bson.D
		status int
	}{
		{"save", mt.Written(1), 200}, {"conflict", mt.Written(0), 409}, {"storage failure", mt.Failure(), 500},
	} {
		t.Run(tc.name, func(t *testing.T) {
			auth, f := accounttest.New(t, mt.Rows("appSettings", settings), mt.Rows("deploymentConfigurations", row), tc.reply, mt.Rows("deploymentConfigurations", row), mt.Value(settings))
			c := operatorConfiguration{firebase: auth.Firebase}
			a := account.Accounts{Sessions: account.Sessions{DB: f.DB}, Settings: service.NewSettings(t.Context(), f.DB, nil)}
			r := httptest.NewRequest("PUT", operatorPath, strings.NewReader(update))
			view, status := c.handle(r, a)
			if status != tc.status {
				t.Fatal(status)
			}
			q := f.Commands[3].Lookup("updates", "0", "q").Document()
			set := f.Commands[3].Lookup("updates", "0", "u", "$set").Document()
			if q.Lookup("version").AsInt64() != 1 || q.Lookup("_id").StringValue() != "deployment-configuration" || !set.Lookup("firebase", "active").Boolean() || set.Lookup("branding", "revision").AsInt64() != 2 || set.Lookup("firebase", "messagingCredentialEnvelope", "ciphertext").StringValue() == "" {
				t.Fatal("lost version precondition or omitted credential")
			}
			if tc.status != 200 {
				if len(f.Commands) != 4 || view != nil {
					t.Fatal("updated dependent settings after failed save")
				}
				return
			}
			raw, err := json.Marshal(view)
			if err != nil || strings.Contains(string(raw), "ciphertext") || strings.Contains(string(raw), "payment") || view["capability"] != "AVAILABLE" || view["branding"].(bson.M)["productName"] != "New project" || view["privacyContact"].(bson.M)["privacyContactEmail"] != "privacy@example.org" || view["integration"].(bson.M)["publicBaseUrl"] != "https://example.org/api/integrations/v1" {
				t.Fatal("unexpected operator response", err)
			}
			emails := f.Commands[5].Lookup("update", "$set", "adminEmails").Array()
			values, err := emails.Values()
			if err != nil || len(values) != 1 || values[0].StringValue() != "admin@example.org" {
				t.Fatal("admin normalization")
			}
		})
	}
}

func TestOperatorFirebaseActivationAndProof(t *testing.T) {
	row := configuredDeployment(t)
	row["firebase"].(bson.M)["active"] = false
	stale := deploymentRow()
	stale["firebase"].(bson.M)["active"] = false
	stale["firebase"].(bson.M)["messagingTestedRevision"] = 0
	for _, tc := range []struct {
		name, method, path, body string
		demo                     bool
		source                   bson.M
		code                     int
		write                    bool
	}{
		{"extra check", "POST", "/tests", `{"kind":"FIREBASE_AUTHENTICATION"} {}`, true, row, 400, false},
		{"invalid update", "PUT", "", "{}", false, row, 400, false},
		{"invalid check", "POST", "/tests", `{"kind":"unknown"}`, false, row, 400, false},
		{"demo check", "POST", "/tests", `{"kind":"FIREBASE_AUTHENTICATION"}`, true, row, 200, false},
		{"demo activation", "POST", "/firebase/activate", "", true, row, 409, false},
		{"unverified secrets", "POST", "/firebase/activate", "", false, stale, 503, false},
		{"activation", "POST", "/firebase/activate", "", false, row, 200, true},
		{"missing browser proof", "POST", "/tests", `{"kind":"FIREBASE_MESSAGING"}`, false, row, 200, true},
	} {
		t.Run(tc.name, func(t *testing.T) {
			auth, f := accounttest.New(t, mt.Rows("appSettings"), mt.Rows("deploymentConfigurations", tc.source), mt.Written(1), mt.Rows("deploymentConfigurations", tc.source))
			a := account.Accounts{Sessions: account.Sessions{DB: f.DB, Demo: tc.demo}, Settings: service.NewSettings(t.Context(), f.DB, nil)}
			c := operatorConfiguration{firebase: auth.Firebase}
			result, code := c.handle(httptest.NewRequest(tc.method, operatorPath+tc.path, strings.NewReader(tc.body)), a)
			if code != tc.code || (len(f.Commands) > 3) != tc.write {
				t.Fatal(code, len(f.Commands))
			}
			if tc.demo && len(f.Commands) != 2 {
				t.Fatal("demo accessed deployment credentials")
			}
			if code == 200 && tc.path == "/tests" && result["success"] != false {
				t.Fatal("reported success without provider proof")
			}
			if tc.write {
				saved := f.Commands[3].Lookup("updates", "0", "u", "$set", "firebase").Document()
				if saved.Lookup("active").Boolean() != (tc.path == "/firebase/activate") {
					t.Fatal("activation state")
				}
				if tc.path == "/tests" && (result["message"] != "operator.configuration.firebase.test.messaging.proof" || saved.Lookup("messagingTestedRevision").Type != bson.TypeNull) {
					t.Fatal("stale proof retained")
				}
			}
		})
	}
}

func TestOperatorConfigurationRefusesIncompleteOrConflictingState(t *testing.T) {
	row := configuredDeployment(t)
	inactive := configuredDeployment(t)
	inactive["firebase"].(bson.M)["active"] = false
	inactive["firebase"].(bson.M)["messagingTestedRevision"] = 0
	missing := deploymentRow()
	delete(missing, "socialLinks")
	for _, tc := range []struct {
		name, method, path, body string
		row                      bson.M
		status                   int
		conflict                 bool
	}{
		{"no links", "GET", "", "", missing, 503, false},
		{"invalid product", "PUT", "", `{"adminEmails":[],"socialLinks":[],"branding":{"productName":" ","logoUrl":""}}`, row, 400, false},
		{"stale revision", "POST", "/firebase/activate", "", inactive, 409, false},
		{"proof conflict", "POST", "/tests", `{"kind":"FIREBASE_MESSAGING"}`, row, 409, true},
	} {
		t.Run(tc.name, func(t *testing.T) {
			fixture := mt.New(t, mt.Rows("deploymentConfigurations", tc.row), mt.Written(0))
			a := account.Accounts{Sessions: account.Sessions{DB: fixture.DB}}
			result, status := (&operatorConfiguration{}).handle(httptest.NewRequest(tc.method, operatorPath+tc.path, strings.NewReader(tc.body)), a)
			if result != nil || status != tc.status || (len(fixture.Commands) == 2) != tc.conflict {
				t.Fatal(status, len(fixture.Commands))
			}
		})
	}
}

func TestDemoDeploymentProviderAvailability(t *testing.T) {
	row := deploymentRow()
	row["payment"] = bson.M{"providerId": "stripe", "credentialEnvelope": bson.M{}, "credentialMask": "***", "publicBaseUrl": "https://example.org"}
	for _, tc := range []struct {
		row    bson.M
		config Config
		code   int
	}{
		{row, Config{}, 200}, {bson.M{}, Config{}, 503}, {row, Config{DemoProvider: func(context.Context) (any, int) { return nil, 502 }}, 502},
	} {
		f := mt.New(t, mt.Rows("deploymentConfigurations", tc.row))
		mux := http.NewServeMux()
		if err := tc.config.Register(t.Context(), mux, bootstrap.Databases{Demo: f.DB}); err != nil {
			t.Fatal(err)
		}
		w := httptest.NewRecorder()
		mux.ServeHTTP(w, httptest.NewRequest("GET", "/deployment/configuration?sessionKind=demo", nil))
		if w.Code != tc.code || strings.Contains(w.Body.String(), "stripe") {
			t.Fatal(w.Code, w.Body)
		}
	}
}
