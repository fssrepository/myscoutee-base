package controller

import (
	"context"
	"encoding/base64"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"

	chat "github.com/fssrepository/myscoutee-base/server/go/domain/chat/controller"
	"github.com/fssrepository/myscoutee-base/server/go/domain/integrations/document"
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
	auth, _ := accounttest.New(t, endpoint(), client, endpoint(), client, mt.Failure())
	mux := http.NewServeMux()
	registerOAuth(mux, auth)
	basic := "Basic " + base64.RawStdEncoding.EncodeToString([]byte("mcp_app:test"))
	const form = "application/x-www-form-urlencoded; charset=utf-8"
	for _, tc := range []struct {
		suffix, media, body string
		headers             []string
		status              int
		reason              string
	}{
		{"", "application/json", "{}", nil, 415, ""},
		{"?client_id=client", form, "", nil, 400, "invalid_request"},
		{"", form, "a=1&a=2", nil, 400, "invalid_request"},
		{"", form, "a=" + strings.Repeat("x", 2049), nil, 400, "invalid_request"},
		{"", form, "", []string{basic, basic}, 400, "invalid_request"},
		{"", form, "", nil, 401, "invalid_client"},
		{"", form, "", []string{"Bearer test"}, 401, "invalid_client"},
		{"", form, "client_id=other", []string{basic}, 401, "invalid_client"},
		{"", form, "client_secret=second", []string{basic}, 401, "invalid_client"},
		{"", form, "", []string{basic}, 401, "invalid_client"},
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
