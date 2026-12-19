package config

import (
	"net/http"
	"os"
	"strings"
	"sync/atomic"

	"github.com/fssrepository/myscoutee-base/server/go/common/util"
	"github.com/fssrepository/myscoutee-base/server/go/domain/platform/dto"
)

type Runtime struct {
	OperatorUser, BootstrapEmail, PasswordSHA256, FirebaseAccountPath, MemberUser, FacebookAppSecret string
	Insecure, StartupFirebase, ChatOnly, DemoMCP                                                     bool
	ManualRedirectURIs, AllowedOrigins                                                               []string
	deploymentFirebase                                                                               atomic.Bool
}

func splitList(raw string) []string {
	return util.DistinctIDs(strings.FieldsFunc(raw, func(r rune) bool { return r == ',' || r == ';' }))
}

func LoadRuntime() *Runtime {
	env := func(name, fallback string) string {
		if value, ok := os.LookupEnv(name); ok {
			return value
		}
		return fallback
	}
	flag := func(name string, fallback bool) bool {
		v, ok := os.LookupEnv(name)
		if !ok {
			return fallback
		}
		return strings.EqualFold(v, "true")
	}
	prod := os.Getenv("SPRING_PROFILES_ACTIVE") == "prod"
	member, path, origins := "member1@myscoutee.local", "../../secrets/firebase-service-account.json", "http://localhost,http://localhost:4200,https://localhost,https://localhost:4200"
	redirects := []string{"http://127.0.0.1:6274/oauth/callback", "http://localhost:6274/oauth/callback"}
	if prod {
		member, path, origins = "", "/run/secrets/firebase-service-account.json", "https://localhost,https://127.0.0.1,http://localhost:8080,http://127.0.0.1:8080"
		redirects = nil
	}
	return &Runtime{OperatorUser: os.Getenv("OPERATOR_USER"), BootstrapEmail: os.Getenv("OPERATOR_BOOTSTRAP_EMAIL"), PasswordSHA256: os.Getenv("OPERATOR_BOOTSTRAP_PASSWORD_SHA256"), Insecure: flag("OPERATOR_BOOTSTRAP_ALLOW_INSECURE", !prod), StartupFirebase: flag("FIREBASE_ENABLED", prod), FirebaseAccountPath: env("FIREBASE_SERVICE_ACCOUNT_PATH", path), ChatOnly: flag("CHAT_ONLY_MODE", false), DemoMCP: flag("CONFIG_MCP_DEMO_ENABLED", !prod), MemberUser: env("MEMBER_USER", member), FacebookAppSecret: os.Getenv("FACEBOOK_APP_SECRET"), AllowedOrigins: splitList(env("WEBSOCKET_ALLOWED_ORIGIN_PATTERNS", origins)), ManualRedirectURIs: redirects}
}

func (c *Runtime) SetDeploymentFirebase(enabled bool) { c.deploymentFirebase.Store(enabled) }
func (c *Runtime) FirebaseEnabled() bool              { return c.StartupFirebase || c.deploymentFirebase.Load() }
func (c *Runtime) MCPDemoEnabled() bool               { return c.DemoMCP && !c.FirebaseEnabled() }
func (c *Runtime) MemberFallback() bool {
	return !c.FirebaseEnabled() && strings.TrimSpace(c.MemberUser) != ""
}

func (c *Runtime) OperatorUsers() []string { return splitList(c.OperatorUser) }
func (c *Runtime) IsOperator(user string) bool {
	for _, u := range c.OperatorUsers() {
		if strings.EqualFold(u, strings.TrimSpace(user)) {
			return true
		}
	}
	return false
}

func (c *Runtime) PasswordAllowed(r *http.Request) bool {
	if c.Insecure {
		return true
	}
	if r == nil {
		return false
	}
	proto, _, _ := strings.Cut(r.Header.Get("X-Forwarded-Proto"), ",")
	return r.TLS != nil || strings.EqualFold(strings.TrimSpace(proto), "https")
}

func (c *Runtime) OperatorNotificationRecipients() dto.OperatorNotificationRecipientsDTO {
	return dto.OperatorNotificationRecipientsDTO{Users: c.OperatorUsers(), BootstrapEmail: c.BootstrapEmail}
}
