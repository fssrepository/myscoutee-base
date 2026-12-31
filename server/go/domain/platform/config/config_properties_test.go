package config

import (
	"net/http/httptest"
	"os"
	"slices"
	"testing"
)

func TestProductionDefaultsKeepDeveloperLoginDisabled(t *testing.T) {
	t.Setenv("SPRING_PROFILES_ACTIVE", "prod")
	for _, name := range []string{"MEMBER_USER", "FIREBASE_SERVICE_ACCOUNT_PATH", "FIREBASE_ENABLED", "OPERATOR_BOOTSTRAP_ALLOW_INSECURE"} {
		// Restore each caller setting when this test completes.
		t.Setenv(name, "")
		if err := os.Unsetenv(name); err != nil {
			t.Fatal(err)
		}
	}
	settings := LoadRuntime()
	if settings.MemberFallback() || !settings.FirebaseEnabled() || settings.FirebaseAccountPath != "/run/secrets/firebase-service-account.json" ||
		len(settings.ManualRedirectURIs) != 0 || settings.PasswordAllowed(nil) || settings.PasswordAllowed(httptest.NewRequest("POST", "http://example.test/", nil)) {
		t.Error("unexpected production login defaults")
	}
	if !settings.PasswordAllowed(httptest.NewRequest("POST", "https://example.test/", nil)) {
		t.Error("secure transport rejected")
	}
}

func TestRuntimeMemberFallbackTracksDeploymentFirebase(t *testing.T) {
	t.Setenv("SPRING_PROFILES_ACTIVE", "dev")
	t.Setenv("MEMBER_USER", "member@example.org")
	t.Setenv("FIREBASE_ENABLED", "false")
	t.Setenv("OPERATOR_BOOTSTRAP_ALLOW_INSECURE", "true")
	t.Setenv("CONFIG_MCP_DEMO_ENABLED", "true")
	c := LoadRuntime()
	if !c.MemberFallback() || !c.MCPDemoEnabled() || !c.PasswordAllowed(httptest.NewRequest("POST", "http://localhost/", nil)) {
		t.Fatal("local login not configured")
	}
	c.SetDeploymentFirebase(true)
	if !c.FirebaseEnabled() || c.MemberFallback() || c.MCPDemoEnabled() {
		t.Error("deployment Firebase did not disable member fallback and demo access")
	}
	c.SetDeploymentFirebase(false)
	if !c.MemberFallback() || c.FirebaseEnabled() {
		t.Error("runtime settings were not restored")
	}
}

func TestOperatorNotificationRecipients(t *testing.T) {
	c := Runtime{OperatorUser: " user1, user2;user1 ; ", BootstrapEmail: "bootstrap@example.org"}
	got := c.OperatorNotificationRecipients()
	if !slices.Equal(got.Users, []string{"user1", "user2"}) || got.BootstrapEmail != c.BootstrapEmail {
		t.Fatal(got)
	}
	if !c.IsOperator(" USER2 ") || c.IsOperator("") || c.IsOperator(c.BootstrapEmail) {
		t.Fatal("unexpected operator access")
	}
}
