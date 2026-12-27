package service

import (
	"context"
	"net/url"
	"strings"
	"testing"
	"time"

	"github.com/fssrepository/myscoutee-base/server/go/common/util"
	"github.com/fssrepository/myscoutee-base/server/go/domain/integrations/document"
	"github.com/fssrepository/myscoutee-base/server/go/domain/integrations/dto"
	mt "github.com/fssrepository/myscoutee-base/server/go/internal/mongotest"
	"go.mongodb.org/mongo-driver/v2/bson"
	"go.mongodb.org/mongo-driver/v2/mongo"
)

const manualID = "ae21bd55-2bf3-4274-87a2-1849a61bd009"

func manualToken() document.IntegrationToken {
	token := tokenRow()
	token.ID, token.OauthClientID = manualID, ""
	token.ClaimedAtISO = util.ISO(time.Now().Add(-time.Hour))
	return token
}

// The original Java McpAuthorizationService distinguishes a manual client
// (bound to an owner) from a public registration shared by several profiles.
func TestManualClientConsent(t *testing.T) {
	ctx := t.Context()
	manual := manualToken()
	custom := manual
	custom.RedirectURI = "https://app.example/personal"
	for _, tc := range []struct {
		name      string
		token     document.IntegrationToken
		redirect  string
		profileID *string
		code      int
	}{
		{"configured callback", manual, redirect, nil, 200},
		{"explicit callback", custom, custom.RedirectURI, new("user"), 200},
		{"no fallback when explicit", custom, redirect, nil, 400},
		{"callback must match exactly", manual, redirect + "&extra=1", nil, 400},
		{"manual profile cannot change", manual, redirect, new("other"), 400},
	} {
		t.Run(tc.name, func(t *testing.T) {
			f := mt.New(t, tokenRows(tc.token), profile(dto.Full), mt.Written(1))
			s := oauth(f)
			s.ManualRedirects = []string{redirect}
			c := consent()
			c.ProfileID = tc.profileID
			c.Authorization.ClientID, c.Authorization.RedirectURI, c.Authorization.State = manualID, tc.redirect, nil
			result, code := s.Authorize(ctx, "user", c, true, nil)
			if code != tc.code {
				t.Fatalf("status %d", code)
			}
			if code != 200 {
				if result != nil || len(f.Commands) != 1 {
					t.Fatal("invalid consent progressed beyond client lookup")
				}
				return
			}
			callback, err := url.Parse(result["url"].(string))
			if err != nil || callback.Query().Has("state") || callback.Query().Get("iss") != origin || !strings.HasPrefix(callback.Query().Get("code"), "mcc_") {
				t.Fatal("invalid manual callback", err)
			}
			if len(f.Commands) != 3 {
				t.Fatalf("manual consent sent %d commands", len(f.Commands))
			}
			saved := f.Commands[2].Lookup("documents", "0").Document()
			if saved.Lookup("clientId").StringValue() != manualID || saved.Lookup("tokenId").StringValue() != manualID || saved.Lookup("ownerUserId").StringValue() != "user" || saved.Lookup("redirectUri").StringValue() != tc.redirect {
				t.Fatal("manual authorization lost its owner or callback")
			}
		})
	}
}

func TestConsentSelectionAndFailureBoundaries(t *testing.T) {
	c := registeredClient()
	p := profile(dto.Full)
	w := mt.Rows("users", integrationProfile{UserID: "user", Workspace: "team", Access: dto.Initial()})
	related := mt.Rows("users", integrationProfile{UserID: "other", AccountID: "user", Access: dto.Initial()})
	deny := func(context.Context, *mongo.Database, string, string, string) (string, int) { return "", 403 }
	forbidden := mt.Rows("users", integrationProfile{UserID: "user", Access: dto.IntegrationAccess{MCP: dto.Full, Clients: map[string]dto.Mode{"connection": dto.Blocked}}})
	for _, tc := range []struct {
		name      string
		preview   bool
		actor     string
		workspace Workspace
		replies   []bson.D
		want      int
	}{
		{"profile missing", false, "user", nil, []bson.D{c, mt.Rows("users")}, 400},
		{"profile read", false, "user", nil, []bson.D{c, mt.Failure()}, 500},
		{"actor missing", false, "other", nil, []bson.D{c, p, mt.Rows("users")}, 400},
		{"actor read", false, "other", nil, []bson.D{c, p, mt.Failure()}, 500},
		{"related profile", false, "other", nil, []bson.D{c, p, related, tokenRows(tokenRow()), mt.Written(1)}, 200},
		{"no workspace service", false, "user", nil, []bson.D{c, w}, 400},
		{"workspace refused", false, "user", deny, []bson.D{c, w}, 403},
		{"preview read", true, "user", nil, []bson.D{c, p, mt.Failure()}, 500},
		{"create read", false, "user", nil, []bson.D{c, p, mt.Failure()}, 500},
		{"blocked connection", false, "user", nil, []bson.D{c, forbidden, tokenRows(tokenRow())}, 400},
		{"no preference", false, "user", nil, []bson.D{c, mt.Rows("users", bson.M{"userId": "user"})}, 400},
		{"code storage", false, "user", nil, []bson.D{c, p, tokenRows(tokenRow()), mt.Failure()}, 500},
	} {
		t.Run(tc.name, func(t *testing.T) {
			f := mt.New(t, tc.replies...)
			got, code := oauth(f).Authorize(t.Context(), tc.actor, consent(), !tc.preview, tc.workspace)
			if code != tc.want || len(f.Commands) != len(tc.replies) || (code != 200 && got != nil) {
				t.Fatalf("status %d after %d requests", code, len(f.Commands))
			}
			if code == 200 && f.Commands[len(f.Commands)-1].Lookup("documents", "0", "ownerUserId").StringValue() != "user" {
				t.Fatal("wrong owner")
			}
		})
	}
}

func TestConsentPreviewUsesOnlyMatchingActiveConnection(t *testing.T) {
	other := tokenRow()
	other.ID, other.OauthClientID = "other", "mcp_other"
	revoked := tokenRow()
	revoked.RevokedAtISO = util.ISO(time.Now())
	for _, tc := range []struct {
		name   string
		tokens bson.D
		mode   dto.Mode
	}{
		{"new client", tokenRows(), dto.Write},
		{"no active connection", tokenRows(scopedToken("api", API), other, revoked), dto.Write},
		{"existing connection", tokenRows(other, tokenRow()), dto.Full},
	} {
		t.Run(tc.name, func(t *testing.T) {
			f := mt.New(t, registeredClient(), profile(dto.Full), tc.tokens)
			got, code := oauth(f).Authorize(t.Context(), "user", consent(), false, nil)
			if code != 200 || got["groupName"] != nil || got["accessMode"] != tc.mode || got["redirectUri"] != redirect || len(f.Commands) != 3 {
				t.Fatal(code, got)
			}
		})
	}
}

func TestOAuthClientAvailability(t *testing.T) {
	manual := manualToken()
	revoked, api, noOwner := manual, manual, manual
	revoked.RevokedAtISO = util.ISO(time.Now())
	api.Scope = API
	noOwner.OwnerUserID = ""
	for _, tc := range []struct {
		name, id, reason string
		reply            bson.D
	}{
		{"absent", "", "invalid_client", nil},
		{"too long", strings.Repeat("x", 81), "invalid_client", nil},
		{"expired registration", clientID, "invalid_client", mt.Rows(document.MCPOAuthClientCollection)},
		{"manual read", manualID, "server_error", mt.Failure()},
		{"no manual token", manualID, "invalid_client", tokenRows()},
		{"revoked", manualID, "invalid_client", tokenRows(revoked)},
		{"wrong scope", manualID, "invalid_client", tokenRows(api)},
		{"non-manual connection", "connection", "invalid_client", tokenRows(tokenRow())},
		{"owner missing", manualID, "invalid_client", tokenRows(noOwner)},
		{"invalid operator callback", manualID, "invalid_request", tokenRows(manual)},
	} {
		t.Run(tc.name, func(t *testing.T) {
			f := mt.New(t, tc.reply)
			s := oauth(f)
			s.ManualRedirects = []string{"http://app.example"}
			out, reason := s.Exchange(t.Context(), nil, tc.id, nil, "")
			if reason != tc.reason || out != nil || (tc.reply == nil && len(f.Commands) != 0) {
				t.Fatal(reason, len(f.Commands))
			}
		})
	}
}

func TestBearerRechecksConnectionAndRegistration(t *testing.T) {
	token := tokenRow()
	revoked, api, other := token, token, token
	revoked.RevokedAtISO = util.ISO(time.Now())
	api.Scope = API
	other.OauthClientID = "mcp_another"
	grant := mt.Rows(document.MCPAuthorizationCollection, document.MCPAuthorization{ID: "grant", ClientID: clientID, TokenID: "connection", OwnerUserID: "user"})
	for _, tc := range []struct {
		name        string
		replies     []bson.D
		unavailable bool
	}{
		{"grant read", []bson.D{mt.Failure()}, true},
		{"grant gone", []bson.D{mt.Rows(document.MCPAuthorizationCollection)}, false},
		{"connection gone", []bson.D{grant, tokenRows()}, false},
		{"connection read", []bson.D{grant, mt.Failure()}, true},
		{"revoked", []bson.D{grant, tokenRows(revoked)}, false},
		{"wrong scope", []bson.D{grant, tokenRows(api)}, false},
		{"other public client", []bson.D{grant, tokenRows(other)}, false},
		{"manual instead of public", []bson.D{grant, tokenRows(manualToken())}, false},
		{"registration expired", []bson.D{grant, tokenRows(token), mt.Rows(document.MCPOAuthClientCollection)}, false},
		{"registration read", []bson.D{grant, tokenRows(token), mt.Failure()}, true},
		{"profile read", []bson.D{grant, tokenRows(token), registeredClient(), mt.Failure()}, true},
		{"profile gone", []bson.D{grant, tokenRows(token), registeredClient(), mt.Rows("users")}, false},
	} {
		t.Run(tc.name, func(t *testing.T) {
			f := mt.New(t, tc.replies...)
			bearer := RandomValue("mca_")
			s := oauth(f)
			identity, err := s.Bearer(t.Context(), bearer)
			if identity != nil || (err != nil) != tc.unavailable || len(f.Commands) != len(tc.replies) {
				t.Fatal("unexpected bearer result", err, len(f.Commands))
			}
			filter := f.Commands[0].Lookup("filter").Document()
			if filter.Lookup("accessHash").StringValue() != hash(bearer) || filter.Lookup("resource").StringValue() != s.Resource() || !filter.Lookup("revoked", "$ne").Boolean() || filter.Lookup("expiresAt", "$gt").Type != bson.TypeDateTime || filter.Lookup("accessExpiresAt", "$gt").Type != bson.TypeDateTime {
				t.Fatal("wrong grant lookup")
			}
			if len(f.Commands) >= 2 {
				owner := f.Commands[1].Lookup("filter").Document()
				if owner.Lookup("_id").StringValue() != "connection" || owner.Lookup("ownerUserId").StringValue() != "user" {
					t.Fatal("wrong connection binding")
				}
			}
			if len(f.Commands) >= 3 {
				registration := f.Commands[2].Lookup("filter").Document()
				if registration.Lookup("_id").StringValue() != clientID || registration.Lookup("expiresAt", "$gt").Type != bson.TypeDateTime {
					t.Fatal("registration lookup did not require a live client")
				}
			}
		})
	}
	for _, raw := range []string{"", RandomValue("msc_"), RandomValue("mcr_"), "mca_short"} {
		if got, err := (OAuth{}).Bearer(t.Context(), raw); got != nil || err != nil {
			t.Fatal("invalid bearer type")
		}
	}
}

func TestSubscriptionKeepsExistingManualGrantBinding(t *testing.T) {
	grant := document.MCPAuthorization{ID: "grant", ClientID: manualID, OwnerUserID: "user"}
	for _, token := range []string{manualID, "another-connection"} {
		f := mt.New(t, mt.Rows(document.MCPAuthorizationCollection, grant), tokenRows(manualToken()), profile(dto.Read))
		s := oauth(f)
		active, err := s.ActiveGrant(t.Context(), "grant", "user", token, manualID)
		if err != nil || active != (token == manualID) {
			t.Fatal("unexpected subscription grant", active, err)
		}
		filter := f.Commands[0].Lookup("filter").Document()
		if filter.Lookup("ownerUserId").StringValue() != "user" || filter.Lookup("clientId").StringValue() != manualID || filter.Lookup("_id").StringValue() != "grant" || filter.Lookup("resource").StringValue() != s.Resource() || filter.Lookup("accessExpiresAt").Type != 0 {
			t.Fatal("subscription grant binding should survive access token refresh")
		}
		if f.Commands[1].Lookup("filter", "_id").StringValue() != manualID {
			t.Fatal("legacy manual grant lost its client binding")
		}
	}
	f := mt.New(t, mt.Failure())
	if active, err := oauth(f).ActiveGrant(t.Context(), "grant", "user", manualID, manualID); active || err == nil {
		t.Fatal("grant read failure ignored")
	}
}

func exchangeForm(grant string) url.Values {
	return url.Values{"resource": {consent().Authorization.Resource}, "grant_type": {grant}, "scope": {MCPScope}, "code": {"code"}, "code_verifier": {strings.Repeat("x", 43)}, "redirect_uri": {redirect}, "refresh_token": {"refresh"}}
}

func TestPublicExchangeValidation(t *testing.T) {
	for _, tc := range []struct{ name, grant, key, value, reason string }{
		{"wrong target", "authorization_code", "resource", origin, "invalid_target"},
		{"wrong scope", "authorization_code", "scope", "write", "invalid_scope"},
		{"unexpected grant", "password", "", "", "unsupported_grant_type"},
		{"bad verifier", "authorization_code", "code_verifier", "short", "invalid_grant"},
		{"missing code", "authorization_code", "code", "", "invalid_grant"},
		{"oversize code", "authorization_code", "code", strings.Repeat("a", 257), "invalid_grant"},
		{"missing refresh", "refresh_token", "refresh_token", "", "invalid_grant"},
		{"oversize refresh", "refresh_token", "refresh_token", strings.Repeat("a", 257), "invalid_grant"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			form := exchangeForm(tc.grant)
			if tc.value == "" {
				form.Del(tc.key)
			} else {
				form.Set(tc.key, tc.value)
			}
			f := mt.New(t, registeredClient())
			result, reason := oauth(f).Exchange(t.Context(), form, clientID, nil, "")
			if result != nil || reason != tc.reason || len(f.Commands) != 1 {
				t.Fatal(reason, len(f.Commands))
			}
		})
	}
	f := mt.New(t, registeredClient())
	if out, reason := oauth(f).Exchange(t.Context(), exchangeForm("authorization_code"), clientID, new("unexpected"), ""); out != nil || reason != "unauthorized_client" {
		t.Fatal(reason)
	}
}

func TestExchangeDoesNotReturnCredentialsAfterFailure(t *testing.T) {
	client := registeredClient()
	grant := mt.Value(document.MCPAuthorization{ClientID: clientID, TokenID: "connection", OwnerUserID: "user"})
	token := tokenRows(tokenRow())
	p := profile(dto.Full)
	for _, tc := range []struct {
		name, kind, reason string
		replies            []bson.D
	}{
		{"code consumed", "authorization_code", "invalid_grant", []bson.D{client, mt.Value(nil)}},
		{"consume failed", "authorization_code", "server_error", []bson.D{client, mt.Failure()}},
		{"connection failed", "authorization_code", "server_error", []bson.D{client, grant, mt.Failure()}},
		{"grant save failed", "authorization_code", "server_error", []bson.D{client, grant, token, client, p, mt.Failure()}},
		{"rotation failed", "refresh_token", "server_error", []bson.D{client, mt.Failure()}},
		{"replay revocation failed", "refresh_token", "server_error", []bson.D{client, mt.Value(nil), mt.Failure()}},
		{"refresh connection failed", "refresh_token", "server_error", []bson.D{client, grant, mt.Failure()}},
		{"revoked after rotation", "refresh_token", "invalid_grant", []bson.D{client, grant, tokenRows()}},
		{"missing expiration", "refresh_token", "invalid_grant", []bson.D{client, grant, token, client, p}},
	} {
		t.Run(tc.name, func(t *testing.T) {
			f := mt.New(t, tc.replies...)
			result, reason := oauth(f).Exchange(t.Context(), exchangeForm(tc.kind), clientID, nil, "")
			if result != nil || reason != tc.reason || len(f.Commands) != len(tc.replies) {
				t.Fatal(reason, len(f.Commands))
			}
		})
	}
}

func TestManualExchangeRequiresMatchingSecretAndOwner(t *testing.T) {
	manual := manualToken()
	manual.ExpiresAtISO = util.ISO(time.Now().Add(10 * time.Minute))
	secret := new(RandomValue("msc_"))
	client := tokenRows(manual)
	identity := mt.Value(manual)
	code := document.MCPAuthorization{ClientID: manualID, OwnerUserID: "user"}
	foreign := code
	foreign.OwnerUserID = "other"
	for _, tc := range []struct {
		name    string
		secret  *string
		reason  string
		replies []bson.D
	}{
		{"absent secret", nil, "unauthorized_client", []bson.D{client}},
		{"invalid secret", secret, "unauthorized_client", []bson.D{client, mt.Value(nil)}},
		{"wrong identity", secret, "unauthorized_client", []bson.D{client, mt.Value(tokenRow()), mt.Written(1)}},
		{"claim failed", secret, "server_error", []bson.D{client, mt.Failure()}},
		{"wrong owner", secret, "invalid_grant", []bson.D{client, identity, mt.Value(foreign), client, profile(dto.Read)}},
		{"manual client", secret, "", []bson.D{client, identity, mt.Value(code), client, profile(dto.Read), mt.Written(1)}},
	} {
		t.Run(tc.name, func(t *testing.T) {
			f := mt.New(t, tc.replies...)
			s := oauth(f)
			s.ManualRedirects = []string{redirect}
			result, reason := s.Exchange(t.Context(), exchangeForm("authorization_code"), manualID, tc.secret, "local")
			if reason != tc.reason || (result == nil) != (reason != "") || len(f.Commands) != len(tc.replies) {
				t.Fatal(reason, len(f.Commands))
			}
			if reason == "" {
				ttl := result["expires_in"].(int64)
				if ttl <= 0 || ttl > 600 || result["scope"] != MCPScope {
					t.Fatal("grant outlives the manual token", ttl)
				}
			}
		})
	}
}

func TestManualPreviewAndConnectionReuse(t *testing.T) {
	ctx := t.Context()
	manual := manualToken()
	f := mt.New(t, tokenRows(manual), profile(dto.Full))
	s := oauth(f)
	s.ManualRedirects = []string{redirect}
	c := consent()
	c.Authorization.ClientID = manualID
	view, status := s.Authorize(ctx, "user", c, false, nil)
	if status != 200 || len(f.Commands) != 2 || view["clientName"] != manual.Name || view["accessMode"] != dto.Write {
		t.Fatal(status, view)
	}
	// A public registration can coexist with a manual key. Only the exact
	// registration reuses the active connection, never another client's key.
	for _, registration := range []string{"", "mcp_new"} {
		f = mt.New(t, tokenRows(manual, tokenRow()), mt.Written(1))
		created, secret, status := oauth(f).Create(ctx, "user", MCP, TokenRequest{}, redirect, registration)
		if status != 200 || secret == "" || created.ID == manualID || created.ID == "connection" || created.OauthClientID != registration || len(f.Commands) != 2 {
			t.Fatal("unrelated connection reused", status)
		}
	}
}
