package transport

import (
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"

	"github.com/fssrepository/myscoutee-base/server/go/common/bootstrap"
	"github.com/fssrepository/myscoutee-base/server/go/domain/help/controller"
	"github.com/fssrepository/myscoutee-base/server/go/internal/accounttest"
	mt "github.com/fssrepository/myscoutee-base/server/go/internal/mongotest"
)

func TestHelpDependenciesAndRouteRegistration(t *testing.T) {
	t.Setenv("FIREBASE_ENABLED", "false")
	t.Setenv("MYSCOUTEE_REMOTE_ACCOUNT_CONSENTS_URL", "https://accounts.example.test")
	token := strings.Repeat("x", 43)
	for _, tc := range []struct {
		accounts, limit, privacy string
		ok                       bool
	}{{"", "1", token, false}, {token, "bad", token, false}, {token, "1", "", false}, {token, "1", token, true}} {
		t.Setenv("MYSCOUTEE_REMOTE_ACCOUNT_CONSENTS_COMMAND_TOKEN", tc.accounts)
		t.Setenv("AUTH_MAX_ACTIVE_SESSIONS", tc.limit)
		t.Setenv("MYSCOUTEE_REMOTE_HELP_PRIVACY_COMMAND_TOKEN", tc.privacy)
		f := mt.New(t, mt.Rows("deploymentConfigurations"))
		mux := http.NewServeMux()
		err := Register(t.Context(), mux, bootstrap.Databases{Real: f.DB}, controller.Config{})
		if (err == nil) != tc.ok {
			t.Fatal(tc.ok, err)
		}
		if tc.ok {
			w := httptest.NewRecorder()
			mux.ServeHTTP(w, accounttest.Member("POST", "/privacy/consents", "{}"))
			if w.Code != 400 || len(f.Commands) != 1 {
				t.Fatal(w.Code, f.Commands)
			}
			if _, pattern := mux.Handler(httptest.NewRequest("GET", "/terms/active", nil)); pattern == "" {
				t.Fatal("missing document routes")
			}
		}
	}
}
