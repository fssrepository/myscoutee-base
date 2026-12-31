package controller

import (
	"context"
	"encoding/base64"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	accountapi "github.com/fssrepository/myscoutee-base/server/go/domain/accounts/api"
	account "github.com/fssrepository/myscoutee-base/server/go/domain/accounts/service"
	chat "github.com/fssrepository/myscoutee-base/server/go/domain/chat/controller"
	"github.com/fssrepository/myscoutee-base/server/go/domain/integrations/api"
	"github.com/fssrepository/myscoutee-base/server/go/domain/integrations/config"
	"github.com/fssrepository/myscoutee-base/server/go/domain/integrations/document"
	"github.com/fssrepository/myscoutee-base/server/go/domain/integrations/dto"
	"github.com/fssrepository/myscoutee-base/server/go/domain/integrations/service"
	"github.com/fssrepository/myscoutee-base/server/go/internal/accounttest"
	mt "github.com/fssrepository/myscoutee-base/server/go/internal/mongotest"
	"go.mongodb.org/mongo-driver/v2/bson"
	"go.mongodb.org/mongo-driver/v2/mongo"
)

func endpoint() bson.D {
	return mt.Rows("deploymentConfigurations", bson.M{"integration": bson.M{"publicBaseUrl": "https://events.example.org/api/integrations/v1"}})
}
func TestOAuthDiscoveryAndRegistrationHTTP(t *testing.T) {
	clients := mt.Rows(document.MCPOAuthClientCollection)
	auth, _ := accounttest.New(t, endpoint(), endpoint(), mt.Failure(), clients, clients, mt.Written(1))
	mux := http.NewServeMux()
	registerOAuth(mux, auth)
	for _, tc := range []struct {
		path, body string
		status     int
		key, want  string
	}{
		{"metadata", "", 200, "token_endpoint", "https://events.example.org/api/mcp/oauth/token"},
		{"resource", "", 200, "resource", "https://events.example.org/mcp/private"},
		{"metadata", "", 503, "error", "server_error"},
		{"register?", "{}", 400, "error", "invalid_request"},
		{"register", "{", 400, "error", "invalid_request"},
		{"register?extra=1", "{}", 400, "error", "invalid_request"},
		{"register", "null", 400, "error", "invalid_client_metadata"},
		{"register", `{"client_name":"App","redirect_uris":["http://remote.example.org/"]}`, 400, "error", "invalid_request"},
		{"register", `{"client_name":"App","redirect_uris":["https://app.example.org/callback"]}`, 201, "client_name", "App"},
	} {
		method := "GET"
		if tc.body != "" {
			method = "POST"
		}
		w := httptest.NewRecorder()
		mux.ServeHTTP(w, httptest.NewRequest(method, "/mcp/oauth/"+tc.path, strings.NewReader(tc.body)))
		var result map[string]any
		if w.Code != tc.status || json.Unmarshal(w.Body.Bytes(), &result) != nil || result[tc.key] != tc.want {
			t.Errorf("%s got %d %s", tc.path, w.Code, w.Body.String())
		}
		if method == "POST" && w.Header().Get("Cache-Control") != "no-store" {
			t.Fatal("cacheable registration")
		}
	}
}

func TestOAuthExchangeHTTPRejectsAmbiguousCredentials(t *testing.T) {
	client := mt.Rows(document.MCPOAuthClientCollection, bson.M{"_id": "mcp_app", "name": "App"})
	auth, _ := accounttest.New(t, endpoint(), client, endpoint(), client, endpoint(), client, mt.Failure())
	mux := http.NewServeMux()
	registerOAuth(mux, auth)
	encode := func(s string) string { return "Basic " + base64.StdEncoding.EncodeToString([]byte(s)) }
	basic := "Basic " + base64.RawStdEncoding.EncodeToString([]byte("mcp_app:test"))
	const form = "application/x-www-form-urlencoded; charset=utf-8"
	for _, tc := range []struct {
		suffix, media, body string
		headers             []string
		status              int
		reason              string
	}{
		{"", "application/json", "{}", nil, 415, ""},
		{"?", form, "", nil, 400, "invalid_request"},
		{"", form, "a=%", nil, 400, "invalid_request"},
		{"", form, "a&b&c&d&e&f&g&h&i&j&k&l&m", nil, 400, "invalid_request"},
		{"", form, "", []string{"Basic " + strings.Repeat("x", 4096)}, 401, "invalid_client"},
		{"", form, "", []string{encode("invalid")}, 401, "invalid_client"},
		{"", form, "", []string{encode("a:b") + "!"}, 401, "invalid_client"},
		{"", form, "", []string{encode("%:b")}, 401, "invalid_client"},
		{"", form, "", []string{encode("a:%")}, 401, "invalid_client"},
		{"", form, "client_id=" + strings.Repeat("x", 81), nil, 401, "invalid_client"},
		{"", form, "client_secret=" + strings.Repeat("x", 257), nil, 401, "invalid_client"},
		{"?client_id=client", form, "", nil, 400, "invalid_request"},
		{"", form, "a=1&a=2", nil, 400, "invalid_request"},
		{"", form, "a=" + strings.Repeat("x", 2049), nil, 400, "invalid_request"},
		{"", form, "", []string{basic, basic}, 400, "invalid_request"},
		{"", form, "", nil, 401, "invalid_client"},
		{"", form, "", []string{"Bearer test"}, 401, "invalid_client"},
		{"", form, "client_id=other", []string{basic}, 401, "invalid_client"},
		{"", form, "client_secret=second", []string{basic}, 401, "invalid_client"},
		{"", form, "", []string{basic}, 401, "invalid_client"},
		{"", form, "client_id=mcp_app", []string{basic}, 401, "invalid_client"},
		{"", form, "client_id=mcp_app&resource=unrelated", nil, 400, "invalid_target"},
		{"", form, "client_id=mcp_app", nil, 503, "server_error"},
	} {
		w := httptest.NewRecorder()
		r := httptest.NewRequest("POST", "/mcp/oauth/token"+tc.suffix, strings.NewReader(tc.body))
		r.Header.Set("Content-Type", tc.media)
		for _, h := range tc.headers {
			r.Header.Add("Authorization", h)
		}
		mux.ServeHTTP(w, r)
		var response struct{ Error string }
		if w.Code != tc.status || (tc.reason != "" && (json.Unmarshal(w.Body.Bytes(), &response) != nil || response.Error != tc.reason)) {
			t.Errorf("want %d %s, got %d %s", tc.status, tc.reason, w.Code, w.Body.String())
		}
		if w.Header().Get("Cache-Control") != "no-store" || w.Header().Get("Pragma") != "no-cache" || (w.Code == 401) != (w.Header().Get("WWW-Authenticate") == `Basic realm="MyScoutee MCP"`) {
			t.Fatal(w.Header())
		}
	}
}

func TestIntegrationSettingsPermissionsAndIssuedSecrets(t *testing.T) {
	tokens := mt.Rows(document.IntegrationTokenCollection)
	profile := mt.Rows("users", bson.M{"userId": "member"})
	auth, f := accounttest.New(t, endpoint(), profile, tokens, endpoint(), profile, tokens, tokens, mt.Written(1), tokens, mt.Written(1), tokens, tokens)
	mux := http.NewServeMux()
	summaries := 0
	c := Config{Summaries: func(ctx context.Context, db *mongo.Database, id string) (bson.M, bson.M, error) {
		if id != "member" || db != f.DB {
			t.Fatal("wrong owner")
		}
		summaries++
		return bson.M{"count": 3}, bson.M{}, nil
	}}
	c.Register(mux, auth, chat.ChatState{})
	for _, tc := range []struct {
		method, path, body string
		code               int
		want               string
	}{
		{"GET", "/admin/client-api/settings", "", 403, ""},
		{"POST", "/admin/client-api/tokens", "{}", 403, ""},
		{"PUT", "/integrations/settings", "{", 400, ""},
		{"POST", "/integrations/mcp/clients", `{"name":"App","redirectUri":"invalid"}`, 400, ""},
		{"POST", "/integrations/tokens", "{", 400, ""},
		{"GET", "/integrations/settings", "", 200, `"affiliate":{"count":3}`},
		{"GET", "/integrations/mcp/settings", "", 200, `"remoteEnabled":true`},
		{"POST", "/integrations/tokens", "", 200, `"value":"msc_`},
		{"POST", "/integrations/mcp/clients", `{"name":"App","redirectUri":"https://app.example.org/callback"}`, 200, `"secret":"msc_`},
		{"POST", "/integrations/tokens", `{"expiresInDays":0}`, 400, ""},
		{"DELETE", "/integrations/tokens/missing", "", 404, ""},
	} {
		w := httptest.NewRecorder()
		mux.ServeHTTP(w, accounttest.Member(tc.method, tc.path, tc.body))
		if w.Code != tc.code || !strings.Contains(w.Body.String(), tc.want) {
			t.Errorf("%s %s got %d want %d and %q", tc.method, tc.path, w.Code, tc.code, tc.want)
		}
		if strings.Contains(w.Body.String(), "tokenHash") || (tc.method == "POST" && w.Code == 200 && w.Header().Get("Cache-Control") != "no-store") {
			t.Fatal("unsafe token response")
		}
	}
	if summaries != 1 {
		t.Fatal("unexpected summaries", summaries)
	}
}

func TestOAuthRefreshResponse(t *testing.T) {
	client := mt.Rows(document.MCPOAuthClientCollection, document.MCPOAuthClient{ID: "mcp_app", Name: "app"})
	grant := mt.Value(document.MCPAuthorization{OwnerUserID: "member", ClientID: "mcp_app", TokenID: "token", ExpiresAt: new(time.Now().Add(2 * time.Hour))})
	token := mt.Rows(document.IntegrationTokenCollection, document.IntegrationToken{ID: "token", OwnerUserID: "member", Scope: service.MCP, OauthClientID: "mcp_app", ExpiresAtISO: "2099-01-01T00:00:00Z"})
	profile := mt.Rows("users", bson.M{"userId": "member", "integrationAccess": bson.M{"mcp": "full"}})
	auth, _ := accounttest.New(t, endpoint(), mt.Failure(), endpoint(), client, grant, token, client, profile)
	for _, want := range []int{500, 200} {
		r := httptest.NewRequest("POST", "/mcp/oauth/token", strings.NewReader("client_id=mcp_app&grant_type=refresh_token&refresh_token=old&resource=https://events.example.org/mcp/private"))
		r.Header.Set("Content-Type", "application/x-www-form-urlencoded")
		w := httptest.NewRecorder()
		exchangeOAuth(auth, w, r)
		var response struct {
			Error  string
			Access string `json:"access_token"`
		}
		if w.Code != want || json.Unmarshal(w.Body.Bytes(), &response) != nil || (want == 500) != (response.Error == "server_error") || (want == 200) != strings.HasPrefix(response.Access, "mca_") {
			t.Fatal(w.Code, response.Error)
		}
	}
}

func TestSettingsAndClientValidation(t *testing.T) {
	tokens := mt.Rows(document.IntegrationTokenCollection)
	profile := mt.Rows("users", bson.M{"userId": "member"})
	client := mt.Rows(document.MCPOAuthClientCollection, document.MCPOAuthClient{ID: "mcp_app", Name: "App", RedirectURIs: []string{"https://app.example/callback"}})
	preview := `{"clientId":"mcp_app","redirectUri":"https://app.example/callback","resource":"https://events.example.org/mcp/private","scope":"myscoutee:api","responseType":"code","codeChallengeMethod":"S256","codeChallenge":"` + strings.Repeat("a", 43) + `"}`
	for _, tc := range []struct {
		method, path, body string
		status             int
		replies            []bson.D
	}{
		{"GET", "/integrations/settings", "", 503, []bson.D{mt.Failure()}},
		{"GET", "/integrations/settings", "", 500, []bson.D{endpoint(), mt.Failure()}},
		{"GET", "/integrations/settings", "", 500, []bson.D{endpoint(), profile, tokens}},
		{"GET", "/integrations/mcp/settings", "", 200, []bson.D{endpoint(), profile, tokens}},
		{"GET", "/admin/client-api/settings", "", 200, []bson.D{endpoint(), profile, tokens}},
		{"PUT", "/integrations/settings", "{}", 400, nil},
		{"PUT", "/integrations/settings", `{"clients":[],"mcpAccess":"full"}`, 500, []bson.D{profile, tokens, mt.Written(1), endpoint(), profile, tokens}},
		{"POST", "/integrations/mcp/authorization?sessionKind=demo", "{}", 400, []bson.D{endpoint()}},
		{"POST", "/integrations/mcp/authorization", "{", 400, []bson.D{endpoint()}},
		{"POST", "/integrations/mcp/consent", "{}", 400, []bson.D{endpoint()}},
		{"POST", "/integrations/mcp/authorization", preview, 200, []bson.D{endpoint(), client, profile, tokens}},
		{"POST", "/admin/client-api/tokens", "", 400, nil},
		{"POST", "/admin/client-api/tokens", `{"expiresInDays":0}`, 400, []bson.D{tokens}},
		{"POST", "/integrations/mcp/clients", "{", 400, nil},
		{"POST", "/integrations/mcp/clients", "{}", 400, nil},
		{"POST", "/integrations/mcp/clients", `{"name":"` + strings.Repeat("a", 81) + `"}`, 400, nil},
		{"POST", "/integrations/mcp/clients", `{"name":"App"}`, 200, []bson.D{tokens, mt.Written(1)}},
	} {
		t.Run(tc.method+tc.path, func(t *testing.T) {
			auth, f := accounttest.New(t, tc.replies...)
			mux := http.NewServeMux()
			c := Config{Summaries: func(context.Context, *mongo.Database, string) (bson.M, bson.M, error) {
				return nil, nil, mongo.ErrNoDocuments
			}}
			if tc.path == "/integrations/mcp/settings" {
				c.Summaries = nil
			}
			c.Register(mux, auth, chat.ChatState{})
			req := accounttest.Member(tc.method, tc.path, tc.body)
			if strings.HasPrefix(tc.path, "/admin") {
				req = account.WithDelegatedActor(req, &account.Principal{AuthenticatedActor: accountapi.AuthenticatedActor{UserID: "member"}, User: bson.M{"userId": "member", "hostTier": "admin"}})
			}
			w := httptest.NewRecorder()
			mux.ServeHTTP(w, req)
			if w.Code != tc.status || len(f.Commands) != 1+len(tc.replies) {
				t.Fatal(w.Code, len(f.Commands))
			}
			if strings.HasSuffix(tc.path, "/consent") && w.Header().Get("Cache-Control") != "no-store" {
				t.Fatal("cacheable consent")
			}
			if tc.body == preview && !strings.Contains(w.Body.String(), `"clientName":"App"`) {
				t.Fatal("missing client name")
			}
		})
	}
}

func TestSubscriptionRefreshChecksGrant(t *testing.T) {
	key := filepath.Join(t.TempDir(), "master")
	if err := os.WriteFile(key, []byte(strings.Repeat("12", 32)), 0600); err != nil {
		t.Fatal(err)
	}
	t.Setenv("OPERATOR_CONFIGURATION_MASTER_KEY_PATH", key)
	count := mt.Rows("items", bson.M{"n": 0})
	f := mt.New(t, count, count, mt.Rows("subscriptions"), count, mt.Rows("subscriptions", bson.M{"verifiedUntil": time.Now().Add(time.Hour)}), endpoint(), mt.Rows("grants"))
	client := &config.Client{IntegrationClientIdentity: &api.IntegrationClientIdentity{OwnerUserID: "member", Scope: service.MCP, AccessMode: dto.Full, GrantID: "grant", TokenID: "token"}, Operator: true}
	client.Accounts.DB = f.DB
	var handler ClientHandler
	Config{}.registerEvents(func(route string, _ bool, h ClientHandler) {
		if strings.HasSuffix(route, "/subscribe") {
			handler = h
		}
	})
	body := `{"name":"operator.attention","arguments":{"resourceId":"node"},"delivery":{"mode":"webhook","url":"https://events.example/notify","secret":"whsec_` + base64.StdEncoding.EncodeToString(make([]byte, 32)) + `"}}`
	got, status := handler(client, httptest.NewRequest("POST", "/", strings.NewReader(body)))
	if status != 200 || got["error"] == nil || len(f.Commands) != 7 {
		t.Fatal(status, got, len(f.Commands))
	}
}
