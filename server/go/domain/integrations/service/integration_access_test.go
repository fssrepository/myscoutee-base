package service

import (
	"context"
	"encoding/json"
	"errors"
	"strings"
	"testing"
	"time"

	store "github.com/fssrepository/myscoutee-base/server/go/common/mongo"
	"github.com/fssrepository/myscoutee-base/server/go/common/util"
	"github.com/fssrepository/myscoutee-base/server/go/domain/integrations/document"
	"github.com/fssrepository/myscoutee-base/server/go/domain/integrations/dto"
	mt "github.com/fssrepository/myscoutee-base/server/go/internal/mongotest"
	"go.mongodb.org/mongo-driver/v2/bson"
	"go.mongodb.org/mongo-driver/v2/mongo"
)

func scopedToken(id, scope string) document.IntegrationToken {
	token := manualToken()
	token.ID, token.Scope = store.MongoID(id), scope
	return token
}

func TestSettingsSeparateManualAdminAndLegacyKeys(t *testing.T) {
	rows := tokenRows(scopedToken("old", ""), scopedToken("admin", Admin), manualToken(), tokenRow())
	for _, tc := range []struct{ scope, base, key string }{
		{Admin, "/api/admin-client/v1", "admin"},
		{API, origin + "/api/integrations/v1", "old"},
		{MCP, "", ""},
	} {
		t.Run(tc.scope, func(t *testing.T) {
			f := mt.New(t, profile(dto.Read), rows)
			view, code := oauth(f).Settings(t.Context(), "user", tc.scope, false)
			if code != 200 {
				t.Fatal(code)
			}
			mcp := view
			if tc.scope != MCP {
				keys := view["tokens"].([]bson.M)
				if view["baseUrl"] != tc.base || len(keys) != 1 || keys[0]["id"] != tc.key {
					t.Fatal("mixed key scopes", view)
				}
				mcp = view["mcp"].(bson.M)
			}
			clients := mcp["clients"].([]bson.M)
			if mcp["remoteEnabled"] != false || mcp["accessMode"] != dto.Read || len(clients) != 2 || clients[0]["clientId"] != manualID || clients[0]["manual"] != true || clients[1]["manual"] != false || clients[1]["clientId"] != clientID {
				t.Fatal("wrong client metadata", mcp)
			}
		})
	}
}

func TestSettingsReadAndSaveFailures(t *testing.T) {
	for _, tc := range []struct {
		name    string
		replies []bson.D
		status  int
	}{
		{"profile read", []bson.D{mt.Failure()}, 500},
		{"unknown owner", []bson.D{mt.Rows("users")}, 404},
		{"token listing", []bson.D{profile(dto.Read), mt.Failure()}, 500},
	} {
		t.Run(tc.name, func(t *testing.T) {
			f := mt.New(t, tc.replies...)
			got, code := oauth(f).Settings(t.Context(), "user", API, true)
			if got != nil || code != tc.status {
				t.Fatal(code, got)
			}
			f = mt.New(t, tc.replies...)
			if code = oauth(f).SaveAccess(t.Context(), "user", API, accessUpdate(t)); code != tc.status || len(f.Commands) != len(tc.replies) {
				t.Fatal(code, len(f.Commands))
			}
		})
	}
}

func accessUpdate(t *testing.T) AccessUpdate {
	t.Helper()
	var request AccessUpdate
	if err := json.Unmarshal([]byte(`{"mcpAccess":"full","clients":[{"id":"connection","accessMode":"read"}]}`), &request); err != nil {
		t.Fatal(err)
	}
	return request
}

func TestSettingsValidateWholeUpdateAndKeepUneditedModes(t *testing.T) {
	p := mt.Rows("users", integrationProfile{UserID: "user", Access: dto.IntegrationAccess{Revision: 3, MCP: dto.Write, Clients: map[string]dto.Mode{"connection": dto.Full}}})
	tokens := tokenRows(scopedToken("api", API), scopedToken("admin", Admin), tokenRow())
	for _, tc := range []struct {
		name           string
		change         func(*AccessUpdate)
		code, commands int
	}{
		{"negative revision", func(r *AccessUpdate) { r.Revision = -1 }, 400, 0},
		{"unsupported mode", func(r *AccessUpdate) { r.MCP = "other" }, 400, 0},
		{"missing clients", func(r *AccessUpdate) { r.Clients = nil }, 400, 0},
		{"too many clients", func(r *AccessUpdate) {
			for len(r.Clients) <= 2*MaxTokens {
				r.Clients = append(r.Clients, r.Clients[0])
			}
		}, 400, 0},
		{"invalid client mode", func(r *AccessUpdate) { r.Clients[0].Mode = "other" }, 400, 2},
		{"missing id", func(r *AccessUpdate) { r.Clients[0].ID = "" }, 400, 2},
		{"duplicate", func(r *AccessUpdate) { r.Clients = append(r.Clients, r.Clients[0]) }, 400, 2},
		{"admin key", func(r *AccessUpdate) { r.Clients[0].ID = "admin" }, 409, 2},
		{"valid", func(r *AccessUpdate) {}, 200, 3},
	} {
		t.Run(tc.name, func(t *testing.T) {
			r := accessUpdate(t)
			r.Revision = 3
			r.Clients[0].ID = "api"
			tc.change(&r)
			f := mt.New(t, p, tokens, mt.Written(1))
			status := oauth(f).SaveAccess(t.Context(), "user", API, r)
			if status != tc.code || len(f.Commands) != tc.commands {
				t.Fatal(status, len(f.Commands))
			}
			if status != 200 {
				return
			}
			update := f.Commands[2].Lookup("updates", "0").Document()
			saved := update.Lookup("u", "$set", "integrationAccess").Document()
			if update.Lookup("q", "integrationAccess.revision").AsInt64() != 3 || saved.Lookup("revision").AsInt64() != 4 || saved.Lookup("clients", "connection").StringValue() != "FULL" || saved.Lookup("clients", "api").StringValue() != "READ" {
				t.Fatal(update)
			}
		})
	}
	f := mt.New(t, profile(dto.Full), tokens, mt.Failure())
	if code := oauth(f).SaveAccess(t.Context(), "user", API, accessUpdate(t)); code != 500 {
		t.Fatal(code)
	}
}

func TestTokenIssueAndClaimBoundaries(t *testing.T) {
	ctx := t.Context()
	for _, tc := range []struct {
		name, owner string
		days        int32
		replies     []bson.D
		status      int
	}{
		{"no profile", "  ", 90, nil, 401},
		{"expired on arrival", "user", 0, []bson.D{tokenRows()}, 400},
		{"write failed", "user", 1, []bson.D{tokenRows(), mt.Failure()}, 500},
		{"independent admin slots", "user", 365, []bson.D{tokenRows(tokenRow(), tokenRow(), tokenRow()), mt.Written(1)}, 200},
	} {
		t.Run(tc.name, func(t *testing.T) {
			f := mt.New(t, tc.replies...)
			token, secret, status := oauth(f).Create(ctx, tc.owner, Admin, TokenRequest{Name: "  client ", Expires: &tc.days}, "", "")
			if status != tc.status || len(f.Commands) != len(tc.replies) {
				t.Fatal(status, len(f.Commands))
			}
			if status != 200 {
				if secret != "" || token.ID != "" {
					t.Fatal("issued credentials on failed operation")
				}
				return
			}
			if token.Name != "client" || token.Scope != Admin || !strings.HasPrefix(secret, "msc_") || token.TokenPrefix != secret[:12] {
				t.Fatal("admin key creation")
			}
		})
	}
	for _, raw := range []struct{ secret, client string }{{"bad", manualID}, {"msc_test", "bad"}} {
		if got, err := (Tokens{}).Authenticate(ctx, raw.secret, raw.client, "", API); err != nil || got != nil {
			t.Fatal("invalid credentials accepted")
		}
	}
	api := scopedToken("api", API)
	expired := api
	expired.ExpiresAtISO = util.ISO(time.Now().Add(-time.Hour))
	for _, token := range []document.IntegrationToken{expired, api} {
		f := mt.New(t, mt.Value(token))
		got, err := oauth(f).Authenticate(ctx, "msc_test", manualID, "", Admin)
		if got != nil || err != nil || f.Commands[0].Lookup("query", "scope").StringValue() != Admin {
			t.Fatal("claim crossed token scopes", err)
		}
	}
	api.ClaimedAtISO = ""
	f := mt.New(t, mt.Value(api), mt.Failure())
	if identity, err := oauth(f).Authenticate(ctx, "msc_test", manualID, "", API); identity != nil || err == nil {
		t.Fatal("claim survived failed address write")
	}
}

func TestTokenRevocationAndRetry(t *testing.T) {
	token := manualToken()
	revoked := token
	revoked.RevokedAtISO = util.ISO(time.Now())
	current := tokenRows(token)
	for _, tc := range []struct {
		name, owner          string
		replies              []bson.D
		disable, failDisable bool
		status               int
	}{
		{"absent owner", "", nil, false, false, 401},
		{"storage error", "user", []bson.D{mt.Failure()}, false, false, 500},
		{"missing token", "user", []bson.D{tokenRows()}, false, false, 404},
		{"other scope", "user", []bson.D{tokenRows(scopedToken(manualID, API))}, false, false, 404},
		{"update failed", "user", []bson.D{current, mt.Failure()}, false, false, 500},
		{"disable failed", "user", []bson.D{current, mt.Written(1)}, true, true, 500},
		{"grant cleanup failed", "user", []bson.D{current, mt.Written(1), mt.Failure()}, true, false, 500},
		{"retry cleanup", "user", []bson.D{tokenRows(revoked), mt.Written(1)}, true, false, 200},
	} {
		t.Run(tc.name, func(t *testing.T) {
			f := mt.New(t, tc.replies...)
			s := oauth(f)
			calls := 0
			s.DisableWebhooks = func(_ context.Context, db *mongo.Database, id string) error {
				calls++
				if db != f.DB || id != manualID {
					t.Fatal("disabled wrong client")
				}
				if tc.failDisable {
					return errors.New("unavailable")
				}
				return nil
			}
			status := s.Revoke(t.Context(), tc.owner, " "+manualID+" ", MCP)
			if status != tc.status || len(f.Commands) != len(tc.replies) || (calls != 0) != tc.disable || calls > 1 {
				t.Fatal(status, calls, len(f.Commands))
			}
			if status == 200 {
				// Retrying cleanup must preserve the initial revocation time.
				q := f.Commands[1].Lookup("updates", "0", "q", "$or").Array()
				if q.Index(0).Document().Lookup("tokenId").StringValue() != manualID || q.Index(1).Document().Lookup("clientId").StringValue() != manualID {
					t.Fatal("incomplete grant cleanup")
				}
			}
		})
	}
}

func TestWebhookActiveRechecksProfileAndToken(t *testing.T) {
	token := tokenRow()
	revoked := token
	revoked.RevokedAtISO = util.ISO(time.Now())
	for _, tc := range []struct {
		name           string
		replies        []bson.D
		active, failed bool
	}{
		{"token read", []bson.D{mt.Failure()}, false, true},
		{"removed", []bson.D{tokenRows()}, false, false},
		{"revoked", []bson.D{tokenRows(revoked)}, false, false},
		{"profile read", []bson.D{tokenRows(token), mt.Failure()}, false, true},
		{"profile removed", []bson.D{tokenRows(token), mt.Rows("users")}, false, false},
		{"blocked", []bson.D{tokenRows(token), profile(dto.Blocked)}, false, false},
		{"allowed", []bson.D{tokenRows(token), profile(dto.Full)}, true, false},
		{"API is independent of MCP", []bson.D{tokenRows(scopedToken("connection", API)), profile(dto.Blocked)}, true, false},
	} {
		t.Run(tc.name, func(t *testing.T) {
			f := mt.New(t, tc.replies...)
			active, err := oauth(f).WebhookActive(t.Context(), "user", "connection")
			if active != tc.active || (err != nil) != tc.failed || len(f.Commands) != len(tc.replies) {
				t.Fatal(active, err, len(f.Commands))
			}
		})
	}
}

func TestRevokingAnAPIKeyLeavesMCPGrantsIntact(t *testing.T) {
	f := mt.New(t, tokenRows(scopedToken("api", API)), mt.Written(1))
	status := oauth(f).Revoke(t.Context(), "user", "api", API)
	if status != 200 || len(f.Commands) != 2 || f.Commands[1].Lookup("updates", "0", "q", "_id").StringValue() != "api" {
		t.Fatal(status, len(f.Commands))
	}
}
