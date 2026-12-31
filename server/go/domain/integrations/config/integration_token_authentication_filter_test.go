package config

import (
	"context"
	"net/http/httptest"
	"strings"
	"testing"

	account "github.com/fssrepository/myscoutee-base/server/go/domain/accounts/service"
	"github.com/fssrepository/myscoutee-base/server/go/domain/integrations/api"
	"github.com/fssrepository/myscoutee-base/server/go/domain/integrations/dto"
	"github.com/fssrepository/myscoutee-base/server/go/domain/integrations/service"
	settings "github.com/fssrepository/myscoutee-base/server/go/domain/platform/config"
	platform "github.com/fssrepository/myscoutee-base/server/go/domain/platform/service"
	"github.com/fssrepository/myscoutee-base/server/go/internal/accounttest"
	mt "github.com/fssrepository/myscoutee-base/server/go/internal/mongotest"
	"go.mongodb.org/mongo-driver/v2/bson"
	"go.mongodb.org/mongo-driver/v2/mongo"
)

func TestIntegrationAdmin(t *testing.T) {
	if ActiveAdmin(bson.M{"userId": "regular", "admin": true}) || !ActiveAdmin(bson.M{"hostTier": "admin"}) || ActiveAdmin(bson.M{"hostTier": "admin", "status": "B"}) {
		t.Fatal("admin client requires active administrator profile")
	}
	c := Client{IntegrationClientIdentity: &api.IntegrationClientIdentity{AccessMode: dto.Write}}
	if c.PersonalRead() {
		t.Fatal("write-only credential")
	}
	c.AccessMode = dto.Read
	if !c.PersonalRead() {
		t.Fatal("personal reader")
	}
	c.Admin = true
	if c.PersonalRead() {
		t.Fatal("role credential used for personal content")
	}
}

func TestIntegrationClientProfile(t *testing.T) {
	access := bson.M{"clients": bson.M{"token": "READ"}}
	for _, tc := range []struct {
		name            string
		row             bson.M
		scope           string
		status          int
		admin, operator bool
	}{
		{"missing", nil, service.API, 401, false, false},
		{"deleted", bson.M{"deletedAtIso": "2026-03-01"}, service.API, 401, false, false},
		{"disabled", bson.M{"profileStatus": "INACTIVE"}, service.API, 401, false, false},
		{"no admin role", bson.M{"admin": true}, service.Admin, 403, false, false},
		{"admin scope", bson.M{"hostTier": "admin"}, service.Admin, 200, false, false},
		{"invalid access", bson.M{"integrationAccess": 42}, service.API, 403, false, false},
		{"invalid clients", bson.M{"integrationAccess": bson.M{"clients": false}}, service.API, 403, false, false},
		{"mcp blocked", bson.M{"integrationAccess": access}, service.MCP, 403, false, false},
		{"reader", bson.M{"integrationAccess": access}, service.API, 200, false, false},
		{"admin email", bson.M{"integrationAccess": access, "email": "Admin@example.test"}, service.API, 200, true, false},
		{"operator", bson.M{"integrationAccess": access, "operator": true}, service.API, 200, false, true},
		{"secondary profile", bson.M{"integrationAccess": access, "operator": true, "accountUserId": "parent"}, service.API, 200, false, false},
	} {
		t.Run(tc.name, func(t *testing.T) {
			reply := mt.Rows("users")
			if tc.row != nil {
				reply = mt.Rows("users", tc.row)
			}
			f := mt.New(t, mt.Rows("appSettings", bson.M{"adminEmails": bson.A{"admin@example.test"}, "adminAccessEnabled": true}), reply)
			a := account.Accounts{Sessions: account.Sessions{DB: f.DB}, Settings: platform.NewSettings(t.Context(), f.DB, nil), Config: &settings.Runtime{}}
			id := &api.IntegrationClientIdentity{OwnerUserID: "owner", Scope: tc.scope, TokenID: "token"}
			client, status := LoadClient(t.Context(), a, id, nil, tc.scope == service.Admin)
			if status != tc.status || (client != nil) != (status == 200) || f.Commands[1].Lookup("filter", "userId").StringValue() != "owner" {
				t.Fatal(client, status, f.Commands)
			}
			if client != nil && (client.Admin != tc.admin || client.Operator != tc.operator || client.PersonalRead() != (tc.scope == service.API && !tc.admin && !tc.operator)) {
				t.Fatal(client)
			}
		})
	}
}

func TestIntegrationWorkspaceLookup(t *testing.T) {
	row := mt.Rows("users", bson.M{"workspaceGroupId": "team", "accountUserId": "account"})
	f := mt.New(t, mt.Failure(), row, row, row)
	a := account.Accounts{Sessions: account.Sessions{DB: f.DB}}
	id := &api.IntegrationClientIdentity{OwnerUserID: "profile", Scope: service.API}
	for _, want := range []int{500, 403, 503, 200} {
		var workspace service.Workspace
		if want != 403 {
			workspace = func(_ context.Context, db *mongo.Database, user, owner, group string) (string, int) {
				if db != f.DB || user != "profile" || owner != "account" || group != "team" {
					t.Fatal(user, owner, group)
				}
				return "Team", want
			}
		}
		got, status := LoadClient(t.Context(), a, id, workspace, false)
		if status != want || want != 200 && got != nil || want == 200 && (got == nil || got.GroupName != "Team") {
			t.Fatal(got, status)
		}
	}
}

func TestIntegrationCredentialsUseOwnerAndScope(t *testing.T) {
	token := func(scope string) bson.D {
		return mt.Value(bson.M{"_id": "token", "ownerUserId": "owner", "expiresAtIso": "2099-01-01T00:00:00Z", "scope": scope})
	}
	owner := mt.Rows("users", bson.M{"userId": "owner", "hostTier": "admin", "accountUserId": "account"})
	auth, f := accounttest.New(t, mt.Failure(), mt.Value(nil), mt.Value(bson.M{"_id": "token", "expiresAtIso": "2099-01-01T00:00:00Z", "claimedAtIso": "2026-01-01T00:00:00Z"}), token(service.API), mt.Written(1), owner, token(service.Admin), mt.Written(1), owner, mt.Failure(), mt.Rows("deploymentConfigurations"), mt.Failure())
	r := httptest.NewRequest("GET", "/", nil)
	r.RemoteAddr = "127.0.0.1:8080"
	r.Header.Set("X-Forwarded-For", "192.0.2.2, 192.0.2.1")
	r.Header.Set("X-MyScoutee-Client-Id", "00000000-0000-0000-0000-000000000001")
	for _, tc := range []struct {
		header string
		admin  bool
		want   int
	}{
		{"", false, 401}, {"Bearer invalid", false, 401}, {"Bearer msc_test", false, 500}, {"Bearer msc_test", false, 401},
		{"Bearer msc_test", false, 401}, {"Bearer msc_test", false, 200}, {"Bearer msc_test", true, 200},
		{"Bearer mca_test", false, 503}, {"Bearer mca_" + strings.Repeat("a", 43), false, 500},
	} {
		r.Header.Set("Authorization", tc.header)
		got, status := Authenticate(auth, r, nil, tc.admin)
		if status != tc.want || (got != nil) != (status == 200) {
			t.Fatal(tc, status)
		}
		if got != nil {
			want := "192.0.2.2"
			if tc.admin {
				want = "127.0.0.1"
			}
			claim := f.Commands[len(f.Commands)-2].Lookup("updates", "0", "u", "$set", "claimedAddress").StringValue()
			if got.OwnerUserID != "owner" || got.Profile["userId"] != "owner" || claim != want {
				t.Fatal(got, claim)
			}
		}
	}
}

func TestClientAddressForwarding(t *testing.T) {
	for _, tc := range []struct{ remote, forwarded, real, want string }{
		{"invalid", "192.0.2.1", "", "invalid"},
		{"192.0.2.3", "192.0.2.1", "", "192.0.2.3"},
		{"2001:db8::1", "192.0.2.1", "", "2001:db8::1"},
		{"10.1.1.1", "invalid, 192.0.2.1", "192.0.2.2", "192.0.2.2"},
		{"::", " 2001:db8::1 , 192.0.2.2", "", "2001:db8::1"},
		{"::1", "", "invalid", "::1"},
	} {
		r := httptest.NewRequest("GET", "/", nil)
		r.Header.Set("X-Forwarded-For", tc.forwarded)
		r.Header.Set("X-Real-IP", tc.real)
		if got := clientAddress(r, tc.remote); got != tc.want {
			t.Error(tc, got)
		}
	}
}
