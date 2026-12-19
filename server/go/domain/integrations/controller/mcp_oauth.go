package controller

import (
	"encoding/base64"
	"encoding/json"
	"github.com/fssrepository/myscoutee-base/server/go/common/bootstrap"
	"github.com/fssrepository/myscoutee-base/server/go/common/util"
	accounts "github.com/fssrepository/myscoutee-base/server/go/domain/accounts/controller"
	"github.com/fssrepository/myscoutee-base/server/go/domain/integrations/service"
	"go.mongodb.org/mongo-driver/v2/bson"
	"mime"
	"net"
	"net/http"
	"net/url"
	"strings"
)

func registerOAuth(mux *http.ServeMux, auth *accounts.Auth) {
	mux.HandleFunc("POST /mcp/oauth/token", func(w http.ResponseWriter, r *http.Request) { exchangeOAuth(auth, w, r) })
	mux.HandleFunc("POST /mcp/oauth/register", func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Cache-Control", "no-store")
		var registration *service.Registration
		if r.URL.RawQuery != "" || r.URL.ForceQuery || json.NewDecoder(http.MaxBytesReader(w, r.Body, 65536)).Decode(&registration) != nil {
			bootstrap.JSON(w, 400, bson.M{"error": "invalid_request"})
			return
		}
		if registration == nil {
			bootstrap.JSON(w, 400, bson.M{"error": "invalid_client_metadata"})
			return
		}
		result, code := registration.Register(r.Context(), auth.MCPRealm().DB)
		bootstrap.JSON(w, code, result)
	})
	for _, path := range []string{"metadata", "resource"} {
		mux.HandleFunc("GET /mcp/oauth/"+path, func(w http.ResponseWriter, r *http.Request) {
			endpoint, err := service.ResolveEndpoint(r.Context(), auth.MCPRealm().DB)
			if err != nil {
				bootstrap.JSON(w, 503, bson.M{"error": "server_error"})
				return
			}
			origin := endpoint.Origin
			if path == "resource" {
				bootstrap.JSON(w, 200, bson.M{"resource": origin + "/mcp/private", "authorization_servers": []string{origin}, "scopes_supported": []string{"myscoutee:api"}, "bearer_methods_supported": []string{"header"}})
				return
			}
			bootstrap.JSON(w, 200, bson.M{"issuer": origin, "authorization_endpoint": origin + "/mcp/authorize", "token_endpoint": origin + "/api/mcp/oauth/token", "registration_endpoint": origin + "/api/mcp/oauth/register", "response_types_supported": []string{"code"}, "grant_types_supported": []string{"authorization_code", "refresh_token"}, "token_endpoint_auth_methods_supported": []string{"none", "client_secret_basic", "client_secret_post"}, "code_challenge_methods_supported": []string{"S256"}, "scopes_supported": []string{"myscoutee:api"}, "authorization_response_iss_parameter_supported": true})
		})
	}
}

func exchangeOAuth(auth *accounts.Auth, w http.ResponseWriter, r *http.Request) {
	w.Header().Set("Cache-Control", "no-store")
	w.Header().Set("Pragma", "no-cache")
	fail := func(reason string) {
		status := 400
		if reason == "unauthorized_client" {
			status, reason = 401, "invalid_client"
			w.Header().Set("WWW-Authenticate", `Basic realm="MyScoutee MCP"`)
		} else if reason == "server_error" {
			status = 500
		}
		bootstrap.JSON(w, status, bson.M{"error": reason})
	}
	media, _, _ := mime.ParseMediaType(r.Header.Get("Content-Type"))
	if media != "application/x-www-form-urlencoded" {
		w.WriteHeader(415)
		return
	}
	headers := r.Header.Values("Authorization")
	r.Body = http.MaxBytesReader(w, r.Body, 128<<10)
	if r.URL.RawQuery != "" || r.URL.ForceQuery || len(headers) > 1 || r.ParseForm() != nil || len(r.PostForm) > 12 {
		fail("invalid_request")
		return
	}
	for _, values := range r.PostForm {
		if len(values) != 1 || util.Length(values[0]) > 2048 {
			fail("invalid_request")
			return
		}
	}
	id := r.PostForm.Get("client_id")
	var secret *string
	if r.PostForm.Has("client_secret") {
		value := r.PostForm.Get("client_secret")
		secret = &value
	}
	if len(headers) == 1 {
		header := headers[0]
		if !strings.HasPrefix(header, "Basic ") || len(header) > 4096 || secret != nil {
			fail("unauthorized_client")
			return
		}
		decoded, err := base64.StdEncoding.DecodeString(header[6:])
		if err != nil {
			decoded, err = base64.RawStdEncoding.DecodeString(header[6:])
		}
		left, right, ok := strings.Cut(string(decoded), ":")
		m, e1 := url.QueryUnescape(left)
		v, e2 := url.QueryUnescape(right)
		if !ok || err != nil || e1 != nil || e2 != nil || r.PostForm.Has("client_id") && id != m {
			fail("unauthorized_client")
			return
		}
		id, secret = m, &v
	}
	if secret != nil && util.Length(*secret) > 256 || util.Length(id) > 80 || len(headers) == 0 && !r.PostForm.Has("client_id") {
		fail("unauthorized_client")
		return
	}
	realm := auth.MCPRealm()
	endpoint, err := service.ResolveEndpoint(r.Context(), realm.DB)
	if err != nil {
		bootstrap.JSON(w, 503, bson.M{"error": "server_error"})
		return
	}
	address, _, _ := net.SplitHostPort(r.RemoteAddr)
	oauth := service.OAuth{Endpoint: endpoint, Tokens: service.Tokens{DB: realm.DB}, ManualRedirects: realm.Config.ManualRedirectURIs}
	result, reason := oauth.Exchange(r.Context(), r.PostForm, id, secret, address)
	if reason != "" {
		fail(reason)
		return
	}
	bootstrap.JSON(w, 200, result)
}
