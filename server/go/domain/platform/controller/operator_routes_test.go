package controller

import (
	"context"
	"errors"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"testing/synctest"
	"time"

	"github.com/fssrepository/myscoutee-base/server/go/common/bootstrap"
	"github.com/fssrepository/myscoutee-base/server/go/domain/accounts/api"
	accounts "github.com/fssrepository/myscoutee-base/server/go/domain/accounts/controller"
	account "github.com/fssrepository/myscoutee-base/server/go/domain/accounts/service"
	localization "github.com/fssrepository/myscoutee-base/server/go/domain/localization/service"
	notifications "github.com/fssrepository/myscoutee-base/server/go/domain/notifications/service"
	"github.com/fssrepository/myscoutee-base/server/go/domain/platform/dto"
	"github.com/fssrepository/myscoutee-base/server/go/domain/platform/service"
	"github.com/fssrepository/myscoutee-base/server/go/internal/accounttest"
	mt "github.com/fssrepository/myscoutee-base/server/go/internal/mongotest"
	"go.mongodb.org/mongo-driver/v2/bson"
	"go.mongodb.org/mongo-driver/v2/mongo"
)

func operatorRequest(mux http.Handler, method, path, body string) *httptest.ResponseRecorder {
	p := &account.Principal{AuthenticatedActor: api.AuthenticatedActor{UserID: "operator"}, Operator: true, User: bson.M{"userId": "operator", "operator": true}}
	r := httptest.NewRequest(method, path, strings.NewReader(body))
	w := httptest.NewRecorder()
	mux.ServeHTTP(w, account.WithDelegatedActor(r, p))
	return w
}

func TestManagedHTTPSRoutes(t *testing.T) {
	const path = "/operator/configuration/tls"
	root := t.TempDir()
	t.Setenv("OPERATOR_TLS_ENABLED", "true")
	t.Setenv("OPERATOR_TLS_STATE_DIR", root)
	if err := os.MkdirAll(filepath.Join(root, "inbox", "requests"), 0700); err != nil {
		t.Fatal(err)
	}
	auth, _ := accounttest.New(t)
	mux := http.NewServeMux()
	RegisterTLS(mux, auth, "")
	for _, tc := range []struct {
		method, suffix, body string
		want                 int
	}{
		{"GET", "", "", 200}, {"GET", "/jobs/invalid", "", 400}, {"GET", "/jobs/tls_" + strings.Repeat("a", 32), "", 404},
		{"PUT", "", `{"mode":"AUTOMATIC","enabled":true,"domain":"test.example","contactEmail":"admin@example.org"} {}`, 400},
		{"POST", "/tests", `{"kind":"DOMAIN","configuration":{"mode":"MANUAL","enabled":true,"domain":"test.example"}} {}`, 400},
		{"PUT", "", "{", 400}, {"PUT", "", `{"mode":"invalid"}`, 400},
		{"PUT", "", `{"mode":"AUTOMATIC","contactEmail":"no@host."}`, 400},
		{"PUT", "", `{"mode":"AUTOMATIC","enabled":true,"domain":"test.example","contactEmail":"admin@example.org"}`, 202},
		{"POST", "/tests", "{", 400}, {"POST", "/tests", "{}", 400},
		{"POST", "/tests", `{"kind":"UNKNOWN","configuration":{}}`, 400},
		{"POST", "/tests", `{"kind":"DOMAIN","configuration":{"mode":"MANUAL","enabled":true,"domain":"test.example"}}`, 202},
		{"POST", "/tests", `{"kind":"CERTIFICATE","configuration":{"mode":"MANUAL","enabled":true,"domain":"test.example"}}`, 400},
	} {
		w := operatorRequest(mux, tc.method, path+tc.suffix, tc.body)
		if w.Code != tc.want {
			t.Error(tc, w.Code, w.Body)
		}
	}
	for _, email := range []string{"none", "@example.org", "a@", "a@b@c", "a @example.org", "a@b."} {
		if tlsContactEmail(email) {
			t.Error(email)
		}
	}
}

func TestOperatorUpdateRoutes(t *testing.T) {
	root := t.TempDir()
	t.Setenv("OPERATOR_UPDATE_STATE_DIR", root)
	t.Setenv("MYSCOUTEE_VERSION", "1.6.1")
	t.Setenv("OPERATOR_UPDATE_GITHUB_REPOSITORY", "")
	t.Setenv("OPERATOR_UPDATE_ENABLED", "true")
	auth, _ := accounttest.New(t)
	mux := http.NewServeMux()
	t.Setenv("OPERATOR_UPDATE_DOWNLOAD_TIMEOUT", "invalid")
	if err := RegisterUpdates(t.Context(), mux, auth, "myscoutee"); err == nil {
		t.Fatal("invalid timeout")
	}
	t.Setenv("OPERATOR_UPDATE_DOWNLOAD_TIMEOUT", "1s")
	if err := RegisterUpdates(t.Context(), mux, auth, "myscoutee"); err != nil {
		t.Fatal(err)
	}
	for _, tc := range []struct {
		method, suffix, body string
		want                 int
	}{
		{"GET", "", "", 200}, {"GET", "/releases", "", 503}, {"GET", "/releases/bad", "", 400},
		{"GET", "/jobs/bad/events?limit=invalid", "", 400}, {"POST", "/jobs/bad/rollback", "", 400},
		{"POST", "", `{"announcementId":"ann_0123456789abcdef0123456789abcdef"} {}`, 400},
		{"POST", "", "{", 400}, {"POST", "", `{"announcementId":"ann_0123456789abcdef0123456789abcdef"}`, 503},
	} {
		w := operatorRequest(mux, tc.method, "/operator/updates"+tc.suffix, tc.body)
		if w.Code != tc.want {
			t.Fatal(tc, w.Code, w.Body)
		}
	}
	if err := os.WriteFile(filepath.Join(root, "jobs"), []byte("file"), 0600); err != nil {
		t.Fatal(err)
	}
	if w := operatorRequest(mux, "GET", "/operator/updates", ""); w.Code != 500 {
		t.Fatal(w.Code)
	}
}

func TestReleaseNotificationsOnlyForNewerVersions(t *testing.T) {
	t.Setenv("OPERATOR_USER", "operator@example.org")
	auth, f := accounttest.New(t, mt.Rows("users"), mt.Failure())
	publisher := auth.RolePublishers()[0]
	page := service.ReleasePage{}
	for _, version := range []string{"invalid", "1.0.0", "1.2.0", "1.3.0"} {
		page.Items = append(page.Items, dto.OperatorAnnouncementDTO{UpdateManifest: &dto.OperatorUpdateManifestDTO{ReleaseVersion: version}})
	}
	u := operatorUpdates{product: "myscoutee"}
	if err := u.notify(t.Context(), page, publisher); err != nil || len(f.Commands) != 1 {
		t.Fatal(err, f.Commands)
	}
	u.config.SoftwareVersion = "1.2.0"
	if err := u.notify(t.Context(), page, publisher); err != nil || len(f.Commands) != 2 {
		t.Fatal(err, f.Commands)
	}
	u.product = "myscoutee-template"
	if err := u.notify(t.Context(), page, publisher); err == nil || len(f.Commands) != 3 {
		t.Fatal(err, f.Commands)
	}
}

func TestOperatorConfigurationCatalogFailure(t *testing.T) {
	row := configuredDeployment(t)
	row["payment"] = bson.M{}
	reply := mt.Rows("deploymentConfigurations", row)
	auth, f := accounttest.NewWithSettings(t, mt.Failure(), mt.Rows("deploymentConfigurations", bson.M{}), reply, reply)
	mux := http.NewServeMux()
	RegisterConfiguration(mux, auth, func(context.Context, *mongo.Database) ([]bson.M, error) { return nil, errors.New("offline") }, nil)
	for _, tc := range []struct {
		method, path, body string
		want               int
	}{
		{"PUT", operatorPath, "{", 400}, {"PUT", operatorPath, "{}", 400},
		{"POST", operatorPath + "/tests", "{", 400}, {"POST", operatorPath + "/tests", "{}", 400},
		{"GET", operatorPath, "", 503}, {"GET", operatorPath, "", 503},
		{"GET", operatorPath, "", 200}, {"PUT", operatorPath, `{"adminEmails":[],"socialLinks":[],"branding":{"productName":"Demo","logoUrl":""}}`, 503},
	} {
		w := operatorRequest(mux, tc.method, tc.path, tc.body)
		if w.Code != tc.want || tc.want == 200 && !strings.Contains(w.Body.String(), "Payment provider catalog is unavailable") {
			t.Fatal(tc, w.Code, w.Body)
		}
	}
	if len(f.Commands) != 6 {
		t.Fatal("unexpected configuration write", f.Commands)
	}
}

func TestOperatorReleaseResponses(t *testing.T) {
	t.Setenv("OPERATOR_USER", "operator@example.org")
	auth, f := accounttest.New(t, mt.Rows("users"), mt.Failure())
	t.Setenv("MYSCOUTEE_VERSION", "unknown")
	if err := RegisterUpdates(t.Context(), http.NewServeMux(), auth, "myscoutee"); err != nil {
		t.Fatal(err)
	}
	u := operatorUpdates{config: service.UpdateConfig{SoftwareVersion: "1.0.0", Enabled: true}, workerCtx: t.Context()}
	page := service.ReleasePage{Items: []dto.OperatorAnnouncementDTO{{UpdateManifest: &dto.OperatorUpdateManifestDTO{ReleaseVersion: "1.1.0"}}}}
	u.loadReleases = func(_ context.Context, version string) (service.ReleasePage, error) {
		if version != "" && version != "1.1.0" {
			t.Fatal(version)
		}
		return page, nil
	}
	mux := http.NewServeMux()
	for _, path := range []string{"/releases", "/releases/{version}"} {
		mux.HandleFunc("GET "+path, auth.RequireOperator(u.releases))
	}
	for _, tc := range []struct {
		path           string
		code, commands int
	}{{"/releases/1.1.0", 200, 1}, {"/releases", 200, 2}, {"/releases", 500, 3}} {
		w := operatorRequest(mux, "GET", tc.path, "")
		if w.Code != tc.code || len(f.Commands) != tc.commands || tc.code == 200 && !strings.Contains(w.Body.String(), "1.1.0") {
			t.Fatal(tc, w.Code, w.Body, len(f.Commands))
		}
	}
	for err, code := range map[error]int{nil: 202, service.ErrUpdateSpace: 507, service.ErrUpdateState: 500} {
		u.approveJob = func(ctx, worker context.Context, user, id, previous string, notify func(service.ReleasePage) error) (dto.OperatorUpdateJobDTO, error) {
			if worker != t.Context() || user != "operator" || id != "release" || previous != "" || notify(service.ReleasePage{}) != nil {
				t.Fatal(user, id, previous)
			}
			return dto.OperatorUpdateJobDTO{JobID: "new-job"}, err
		}
		w := operatorRequest(http.HandlerFunc(auth.RequireOperator(u.approve)), "POST", "/operator/updates", `{"announcementId":"release"}`)
		if w.Code != code || err == nil && !strings.Contains(w.Body.String(), "new-job") {
			t.Fatal(err, w.Code, w.Body)
		}
	}
}

func TestScheduledReleaseChecks(t *testing.T) {
	key := filepath.Join(t.TempDir(), "key")
	synctest.Test(t, func(t *testing.T) {
		ctx, cancel := context.WithCancel(t.Context())
		defer cancel()
		calls := 0
		u := operatorUpdates{config: service.UpdateConfig{ReleasePublicKeyPath: key, SoftwareVersion: "1.0.0"}}
		u.loadReleases = func(_ context.Context, version string) (service.ReleasePage, error) {
			calls++
			if calls == 1 {
				return service.ReleasePage{}, nil
			}
			if calls == 3 {
				cancel()
			}
			return service.ReleasePage{}, service.ErrReleaseSource
		}
		go u.checkNotifications(ctx, []notifications.RolePublisher{{}})
		synctest.Wait()
		time.Sleep(2 * time.Minute)
		synctest.Wait()
		if err := os.Mkdir(key, 0700); err != nil {
			t.Fatal(err)
		}
		time.Sleep(6 * time.Hour)
		synctest.Wait()
		if calls != 0 {
			t.Fatal("checked without regular key")
		}
		if err := os.Remove(key); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(key, nil, 0600); err != nil {
			t.Fatal(err)
		}
		for i := 1; i <= 3; i++ {
			time.Sleep(6 * time.Hour)
			synctest.Wait()
			if calls != i {
				t.Fatal(calls)
			}
		}
		if ctx.Err() == nil {
			t.Fatal("expected cancellation")
		}
	})
}

func TestConfigurationTestWithoutCredentialsDoesNotWrite(t *testing.T) {
	row := deploymentRow()
	firebase := row["firebase"].(bson.M)
	firebase["active"] = false
	delete(firebase, "authenticationCredentialEnvelope")
	t.Setenv("FIREBASE_ENABLED", "false")
	f := mt.New(t, mt.Rows("deploymentConfigurations"), mt.Rows("deploymentConfigurations", row))
	labels := localization.Consumer(func(context.Context, string, string, string) (localization.Bundle, error) {
		return localization.Bundle{Lang: "en", Data: map[string]string{"operator.configuration.firebase.test.authentication.unavailable": "No credentials"}}, nil
	})
	auth, err := accounts.NewAuth(t.Context(), bootstrap.Databases{Real: f.DB}, map[*mongo.Database]*localization.Cache{f.DB: labels})
	if err != nil {
		t.Fatal(err)
	}
	mux := http.NewServeMux()
	RegisterConfiguration(mux, auth, nil, nil)
	w := operatorRequest(mux, "POST", operatorPath+"/tests", `{"kind":"FIREBASE_AUTHENTICATION"}`)
	if w.Code != 200 || !strings.Contains(w.Body.String(), `"success":false`) || !strings.Contains(w.Body.String(), "No credentials") || len(f.Commands) != 2 {
		t.Fatal(w.Code, w.Body, len(f.Commands))
	}
}

func TestOperatorConfigurationUpdateFailures(t *testing.T) {
	row := configuredDeployment(t)
	const prefix = `{"adminEmails":[],"branding":{"productName":"Demo","logoUrl":""},"socialLinks":`
	c := operatorConfiguration{providers: func(context.Context, *mongo.Database) ([]bson.M, error) { return []bson.M{}, nil }}
	f := mt.New(t, mt.Rows("deploymentConfigurations", row))
	a := account.Accounts{Sessions: account.Sessions{DB: f.DB}}
	r := httptest.NewRequest("PUT", operatorPath, strings.NewReader(prefix+`[{"provider":"bad name","label":"web","url":"https://example.org"}]}`))
	if _, status := c.handle(r, a); status != 400 || len(f.Commands) != 1 {
		t.Fatal(status)
	}
	delete(row, "payment")
	f = mt.New(t, mt.Rows("appSettings"), mt.Rows("deploymentConfigurations", row), mt.Written(1), mt.Failure())
	a = account.Accounts{Sessions: account.Sessions{DB: f.DB, Demo: true}, Settings: service.NewSettings(t.Context(), f.DB, nil)}
	r = httptest.NewRequest("PUT", operatorPath, strings.NewReader(prefix+`[]}`))
	if _, status := (&operatorConfiguration{}).handle(r, a); status != 500 || len(f.Commands) != 4 {
		t.Fatal(status, len(f.Commands))
	}
}
