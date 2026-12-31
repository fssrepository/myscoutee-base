package config

import "testing"

func TestRegionSecurityRequiresExplicitTrue(t *testing.T) {
	for raw, want := range map[string]bool{"": false, "TRUE": true, "1": false} {
		t.Setenv("AUTH_REGION_SECURITY_ENABLED", raw)
		if LoadRegionSecurity().Enabled() != want {
			t.Fatal(raw)
		}
	}
}
