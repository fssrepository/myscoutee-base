package service

import (
	"strings"
	"testing"

	"github.com/fssrepository/myscoutee-base/server/go/domain/integrations/dto"
)

func TestMCPAuthorization(t *testing.T) {
	// S256 verifier and challenge from RFC 7636, appendix B.
	if hash("dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk") != "E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM" {
		t.Fatal("S256 challenge mismatch")
	}
	for _, uri := range []string{"http://127.0.0.1:6274/oauth/callback", "http://[::1]:8080/cb", "http://localhost/cb", "https://example.org/cb%23x", "https://example.org/cb?from=app"} {
		if !RedirectURI(uri) {
			t.Fatal(uri)
		}
	}
	for _, uri := range []string{"http://example.org/cb", "https://[", "https:///cb", "https://example.org/" + strings.Repeat("x", 2048), "https://app.example/cb#", "https://user@example.org/cb", "https://example.org/#token", "https://*.example.org/cb"} {
		if RedirectURI(uri) {
			t.Fatal(uri)
		}
	}
	access := dto.IntegrationAccess{MCP: accessMode("READ"), Clients: map[string]dto.Mode{"app": accessMode("FULL")}}
	if access.Effective("app", true) != dto.Read || access.Effective("app", false) != dto.Full {
		t.Fatal("profile limit lost")
	}
	access.MCP = accessMode("unknown")
	if access.Effective("app", true) != dto.Blocked {
		t.Fatal("unexpected access")
	}
}
