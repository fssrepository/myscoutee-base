// Package accounttest prepares authenticated handler tests with no running services.
package accounttest

import (
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"

	"github.com/fssrepository/myscoutee-base/server/go/common/bootstrap"
	changes "github.com/fssrepository/myscoutee-base/server/go/common/config/mongo"
	"github.com/fssrepository/myscoutee-base/server/go/domain/accounts/api"
	"github.com/fssrepository/myscoutee-base/server/go/domain/accounts/controller"
	"github.com/fssrepository/myscoutee-base/server/go/domain/accounts/service"
	mt "github.com/fssrepository/myscoutee-base/server/go/internal/mongotest"
	"github.com/fssrepository/myscoutee-base/server/go/internal/testutil"
	"go.mongodb.org/mongo-driver/v2/bson"
	"go.mongodb.org/mongo-driver/v2/mongo"
)

// New consumes the deployment read issued by NewAuth before the handler replies.
func New(t *testing.T, replies ...bson.D) (*controller.Auth, *mt.Fixture) {
	t.Helper()
	return newAuth(t, false, replies)
}

// NewWithSettings initializes the same app settings cache used by the server
// when resolving administrator and operator roles.
func NewWithSettings(t *testing.T, replies ...bson.D) (*controller.Auth, *mt.Fixture) {
	t.Helper()
	return newAuth(t, true, replies)
}

func newAuth(t *testing.T, settings bool, replies []bson.D) (*controller.Auth, *mt.Fixture) {
	t.Helper()
	t.Setenv("FIREBASE_ENABLED", "false")
	t.Setenv("AUTH_MAX_ACTIVE_SESSIONS", "2")
	t.Setenv("CONFIG_MCP_DEMO_ENABLED", "false")
	setup := []bson.D{mt.Rows("deploymentConfigurations")}
	if settings {
		setup = append(setup, mt.Rows("appSettings"))
	}
	f := mt.New(t, append(setup, replies...)...)
	db := bootstrap.Databases{Demo: f.DB, Real: f.DB}
	if settings {
		db.Changes = map[*mongo.Database]*changes.Changes{f.DB: {}}
	}
	auth, err := controller.NewAuth(t.Context(), db, nil)
	testutil.Require(t, err)
	return auth, f
}

func Member(method, path, body string) *http.Request {
	r := httptest.NewRequest(method, path, strings.NewReader(body))
	return service.WithDelegatedActor(r, &service.Principal{AuthenticatedActor: api.AuthenticatedActor{UserID: "member"}, User: bson.M{"userId": "member", "workspaceGroupId": "workspace"}})
}
