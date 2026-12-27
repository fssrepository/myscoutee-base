package service

import (
	"context"
	"encoding/json"
	"net/url"
	"slices"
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

const redirect = "https://app.example/callback?lang=hu"
const clientID = "mcp_test"
const origin = "https://node.example"

func oauth(f *mt.Fixture) OAuth {
	return OAuth{Tokens: Tokens{DB: f.DB}, Endpoint: Endpoint{Origin: origin, BaseURL: origin + "/api/integrations/v1"}}
}
func countReply(n int) bson.D { return mt.Rows("items", bson.M{"n": n}) }
func registeredClient() bson.D {
	return mt.Rows(document.MCPOAuthClientCollection, document.MCPOAuthClient{ID: clientID, Name: "test", RedirectURIs: []string{redirect}})
}
func profile(mode dto.Mode) bson.D {
	return mt.Rows("users", integrationProfile{UserID: "user", Access: dto.IntegrationAccess{MCP: mode, Clients: map[string]dto.Mode{"connection": dto.Full}}})
}
func tokenRow() document.IntegrationToken {
	return document.IntegrationToken{ID: "connection", Name: "example", OwnerUserID: "user", Scope: MCP, OauthClientID: clientID, ExpiresAtISO: util.ISO(time.Now().Add(24 * time.Hour))}
}
func tokenRows(rows ...any) bson.D { return mt.Rows(document.IntegrationTokenCollection, rows...) }

func TestDynamicClientRegistrationLimitsAndMetadata(t *testing.T) {
	for _, tc := range []struct {
		name    string
		replies []bson.D
		status  int
	}{
		{"valid", []bson.D{countReply(0), countReply(9999), mt.Written(1)}, 201},
		{"throttled", []bson.D{countReply(60)}, 429}, {"total limit", []bson.D{countReply(59), countReply(10000)}, 429},
		{"unavailable", []bson.D{mt.Failure()}, 500},
		{"total unavailable", []bson.D{countReply(1), mt.Failure()}, 500},
		{"insert failed", []bson.D{countReply(0), countReply(0), mt.Failure()}, 500},
	} {
		t.Run(tc.name, func(t *testing.T) {
			f := mt.New(t, tc.replies...)
			r := Registration{Name: "  app  ", Redirects: []string{redirect, redirect}, AuthMethod: new("none"), Scope: new(MCPScope), ResponseTypes: []string{"code"}, GrantTypes: []string{"authorization_code", "refresh_token"}}
			out, status := r.Register(t.Context(), f.DB)
			if status != tc.status || len(f.Commands) != len(tc.replies) {
				t.Fatal(out, status, f.Commands)
			}
			if status == 201 {
				inserted := f.Commands[2].Lookup("documents", "0").Document()
				if !strings.HasPrefix(out["client_id"].(string), "mcp_") || out["client_id"] != inserted.Lookup("_id").StringValue() || out["client_name"] != "app" || !slices.Equal(out["redirect_uris"].([]string), []string{redirect}) || out["token_endpoint_auth_method"] != "none" {
					t.Fatal(out)
				}
				if inserted.Lookup("expiresAt").DateTime()-inserted.Lookup("createdAt").DateTime() != (90 * 24 * time.Hour).Milliseconds() {
					t.Fatal(inserted)
				}
			}
		})
	}
	for _, r := range []Registration{
		{},
		{Name: strings.Repeat("x", 81), Redirects: []string{redirect}},
		{Name: "user"},
		{Name: "user", Redirects: make([]string, 6)},
		{Name: "user", Redirects: []string{"http://example.org"}},
		{Name: "user", Redirects: []string{redirect}, GrantTypes: []string{"refresh_token"}},
		{Name: "user", Redirects: []string{redirect}, GrantTypes: []string{"authorization_code", "password"}},
		{Name: "user", Redirects: []string{redirect}, ResponseTypes: []string{"token"}},
		{Name: "user", Redirects: []string{redirect}, AuthMethod: new("client_secret_post")},
		{Name: "user", Redirects: []string{redirect}, Scope: new("admin")},
	} {
		if out, code := r.Register(t.Context(), nil); code != 400 || out["error"] == nil {
			t.Fatal(out, code)
		}
	}
}

func consent() Consent {
	return Consent{ProfileID: new("user"), Approve: true, Authorization: Authorization{ClientID: clientID, RedirectURI: redirect, Scope: MCPScope, ResponseType: "code", Method: "S256", Challenge: hash(strings.Repeat("x", 43)), Resource: origin + "/mcp/private", State: new("a+b & ár")}}
}
func TestOAuthConsentAndCodeExchange(t *testing.T) {
	ctx := t.Context()
	token := tokenRow()
	f := mt.New(t, registeredClient(), profile(dto.Full), tokenRows(token), mt.Written(1))
	result, status := oauth(f).Authorize(ctx, "user", consent(), true, nil)
	if status != 200 || len(f.Commands) != 4 {
		t.Fatal(result, status, f.Commands)
	}
	callback, err := url.Parse(result["url"].(string))
	if err != nil || callback.Query().Get("state") != "a+b & ár" || callback.Query().Get("lang") != "hu" || callback.Query().Get("iss") != origin {
		t.Fatal(callback, err)
	}
	code := callback.Query().Get("code")
	var saved document.MCPAuthorization
	if err = bson.Unmarshal(f.Commands[3].Lookup("documents", "0").Document(), &saved); err != nil || saved.Kind != "code" || string(saved.ID) != hash(code) || saved.TokenID != "connection" || saved.OwnerUserID != "user" || saved.ExpiresAt == nil || time.Until(*saved.ExpiresAt) > 5*time.Minute {
		t.Fatal(saved, err)
	}
	form := url.Values{"resource": {saved.Resource}, "grant_type": {"authorization_code"}, "code": {code}, "code_verifier": {strings.Repeat("x", 43)}, "redirect_uri": {redirect}}
	f = mt.New(t, registeredClient(), mt.Value(saved), tokenRows(token), registeredClient(), profile(dto.Full), mt.Written(1))
	result, reason := oauth(f).Exchange(ctx, form, clientID, nil, "")
	if reason != "" || result["token_type"] != "Bearer" || result["expires_in"] != int64(3600) {
		t.Fatal(result, reason)
	}
	consumed := f.Commands[1]
	if !consumed.Lookup("remove").Boolean() || consumed.Lookup("query", "challenge").StringValue() != saved.Challenge || consumed.Lookup("query", "redirectUri").StringValue() != redirect {
		t.Fatal(consumed)
	}
	var grant document.MCPAuthorization
	raw := f.Commands[5].Lookup("documents", "0").Document()
	access, refresh := result["access_token"].(string), result["refresh_token"].(string)
	if err = bson.Unmarshal(raw, &grant); err != nil || grant.Kind != "grant" || grant.AccessHash != hash(access) || grant.RefreshHash != hash(refresh) || strings.Contains(string(raw), access) || strings.Contains(string(raw), refresh) {
		t.Fatal("incorrect stored grant", err)
	}
	f = mt.New(t, mt.Rows(document.MCPAuthorizationCollection, grant), tokenRows(token), registeredClient(), profile(dto.Full))
	identity, err := oauth(f).Bearer(ctx, access)
	if err != nil || identity == nil || identity.OwnerUserID != "user" || identity.GrantID != string(grant.ID) || identity.TokenID != "connection" {
		t.Fatal(identity, err)
	}
	f = mt.New(t, mt.Rows(document.MCPAuthorizationCollection, grant), tokenRows(token), registeredClient(), profile(dto.Blocked))
	if active, err := oauth(f).ActiveGrant(ctx, string(grant.ID), "user", "connection", clientID); active || err != nil {
		t.Fatal("grant survived blocked profile", err)
	}

	form.Set("grant_type", "refresh_token")
	form.Set("refresh_token", refresh)
	f = mt.New(t, registeredClient(), mt.Value(grant), tokenRows(token), registeredClient(), profile(dto.Full))
	rotated, reason := oauth(f).Exchange(ctx, form, clientID, nil, "")
	if reason != "" || rotated["refresh_token"] == refresh || rotated["access_token"] == access || f.Commands[1].Lookup("update", "$addToSet", "usedRefreshHashes").StringValue() != grant.RefreshHash {
		t.Fatal("rotation", reason)
	}
	f = mt.New(t, registeredClient(), mt.Value(nil), mt.Written(1))
	if got, reason := oauth(f).Exchange(ctx, form, clientID, nil, ""); got != nil || reason != "invalid_grant" {
		t.Fatal(got, reason)
	}
	revoke := f.Commands[2].Lookup("updates", "0").Document()
	if revoke.Lookup("q", "clientId").StringValue() != clientID || revoke.Lookup("q", "usedRefreshHashes").StringValue() != grant.RefreshHash || !revoke.Lookup("u", "$set", "revoked").Boolean() {
		t.Fatal(revoke)
	}
}
func TestOAuthConsentGuards(t *testing.T) {
	for _, tc := range []struct {
		name    string
		change  func(*Consent)
		replies []bson.D
		status  int
	}{
		{"implicit response", func(c *Consent) { c.Authorization.ResponseType = "token" }, nil, 400},
		{"malformed challenge", func(c *Consent) { c.Authorization.Challenge = "short" }, nil, 400},
		{"state too long", func(c *Consent) { c.Authorization.State = new(strings.Repeat("a", 1025)) }, nil, 400},
		{"wrong resource", func(c *Consent) { c.Authorization.Resource = origin }, []bson.D{registeredClient()}, 400},
		{"wrong scope", func(c *Consent) { c.Authorization.Scope = "admin" }, []bson.D{registeredClient()}, 400},
		{"client missing", func(c *Consent) { c.Authorization.ClientID = "" }, nil, 400},
		{"malformed", func(c *Consent) { c.Authorization.Method = "plain" }, nil, 400},
		{"unregistered", func(c *Consent) { c.Authorization.RedirectURI = "https://other.example" }, []bson.D{registeredClient()}, 400},
		{"missing profile", func(c *Consent) { c.ProfileID = nil }, []bson.D{registeredClient()}, 400},
		{"blocked", nil, []bson.D{registeredClient(), profile(dto.Blocked)}, 400},
		{"cross account", func(c *Consent) { c.ProfileID = new("other") }, []bson.D{registeredClient(), mt.Rows("users", bson.M{"userId": "other"}), profile(dto.Full)}, 403},
		{"rejected", func(c *Consent) { c.Approve = false }, []bson.D{registeredClient(), profile(dto.Full)}, 200},
		{"unavailable", nil, []bson.D{mt.Failure()}, 500},
	} {
		t.Run(tc.name, func(t *testing.T) {
			c := consent()
			if tc.change != nil {
				tc.change(&c)
			}
			f := mt.New(t, tc.replies...)
			got, status := oauth(f).Authorize(t.Context(), "user", c, true, nil)
			if status != tc.status || len(f.Commands) != len(tc.replies) {
				t.Fatal(got, status, f.Commands)
			}
			if status == 200 && !strings.Contains(got["url"].(string), "&error=access_denied&") {
				t.Fatal(got)
			}
		})
	}
	f := mt.New(t, registeredClient(), mt.Rows("users", integrationProfile{UserID: "user", Workspace: "team", Access: dto.IntegrationAccess{MCP: dto.Full}}), tokenRows(tokenRow()))
	got, status := oauth(f).Authorize(t.Context(), "user", consent(), false, func(_ context.Context, _ *mongo.Database, owner, account, workspace string) (string, int) {
		if owner != "user" || account != "user" || workspace != "team" {
			t.Error("wrong workspace lookup")
		}
		return "Club", 200
	})
	if status != 200 || got["groupName"] != "Club" || got["clientName"] != "test" || got["profileId"] != "user" {
		t.Fatal(got, status)
	}
}
func TestIntegrationTokenIssueClaimSettingsAndRevocation(t *testing.T) {
	ctx := t.Context()
	f := mt.New(t, tokenRows(), mt.Written(1))
	token, secret, status := oauth(f).Create(ctx, " user ", API, TokenRequest{}, "", "")
	if status != 200 || token.Name != "Integration key 1" || !strings.HasPrefix(secret, "msc_") || token.TokenHash != hash(secret) || strings.Contains(string(f.Commands[1]), secret) {
		t.Fatal("key issue", status)
	}
	client := "22222222-AAAA-4444-BBBB-333333333333"
	f = mt.New(t, mt.Value(token), mt.Written(1))
	identity, err := oauth(f).Authenticate(ctx, secret, client, "  remote ", API)
	if err != nil || identity == nil || identity.TokenID != string(token.ID) || identity.ClientID != strings.ToLower(client) {
		t.Fatal(identity, err)
	}
	if f.Commands[0].Lookup("update", "$set", "claimedClientIdHash").StringValue() != hash(identity.ClientID) || f.Commands[1].Lookup("updates", "0", "u", "$set", "claimedAddress").StringValue() != "remote" {
		t.Fatal("claim not bound to client")
	}
	revoked := token
	revoked.RevokedAtISO = util.ISO(time.Now())
	f = mt.New(t, profile(dto.Read), tokenRows(token, tokenRow(), revoked))
	view, status := oauth(f).Settings(ctx, "user", API, true)
	raw, err := json.Marshal(view)
	if err != nil || status != 200 || len(view["tokens"].([]bson.M)) != 1 || len(view["mcp"].(bson.M)["clients"].([]bson.M)) != 1 || strings.Contains(string(raw), token.TokenHash) || strings.Contains(string(raw), secret) {
		t.Fatal("settings leaked or omitted token", err)
	}
	f = mt.New(t, tokenRows(tokenRow()), mt.Written(1), mt.Written(1))
	disabled := ""
	s := oauth(f)
	s.DisableWebhooks = func(_ context.Context, _ *mongo.Database, id string) error { disabled = id; return nil }
	if status = s.Revoke(ctx, "user", "connection", MCP); status != 200 || disabled != "connection" || !f.Commands[2].Lookup("updates", "0", "u", "$set", "revoked").Boolean() {
		t.Fatal(status, disabled)
	}
	f = mt.New(t, tokenRows(token, token, token), tokenRows())
	s = oauth(f)
	if _, _, code := s.Create(ctx, "user", API, TokenRequest{}, "", ""); code != 409 {
		t.Fatal(code)
	}
	if _, _, code := s.Create(ctx, "user", API, TokenRequest{Expires: new(int32(366))}, "", ""); code != 400 {
		t.Fatal(code)
	}
}
func TestIntegrationAccessCompareAndSet(t *testing.T) {
	for _, tc := range []struct {
		name, id         string
		revision         int64
		modified, status int
	}{
		{"success", "connection", 0, 1, 200}, {"stale revision", "connection", 1, 0, 409}, {"unknown token", "other", 0, 0, 409}, {"concurrent edit", "connection", 0, 0, 409},
	} {
		t.Run(tc.name, func(t *testing.T) {
			req := accessUpdate(t)
			req.Clients[0].ID = tc.id
			req.Revision = tc.revision
			f := mt.New(t, profile(dto.Write), tokenRows(tokenRow()), mt.Written(tc.modified))
			if status := oauth(f).SaveAccess(t.Context(), "user", API, req); status != tc.status {
				t.Fatal(status)
			}
			if tc.status == 200 {
				set := f.Commands[2].Lookup("updates", "0", "u", "$set", "integrationAccess").Document()
				if set.Lookup("clients", "connection").StringValue() != "READ" || set.Lookup("mcp").StringValue() != "FULL" || set.Lookup("revision").AsInt64() != 1 {
					t.Fatal(set)
				}
			}
		})
	}
}
