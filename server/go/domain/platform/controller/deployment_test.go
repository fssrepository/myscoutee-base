package controller

import (
	"strings"
	"testing"

	"go.mongodb.org/mongo-driver/v2/bson"
)

func deploymentRow() bson.M {
	firebase := bson.M{
		"active": true, "projectId": "test", "revision": 1,
		"authenticationTestedRevision": 1, "messagingTestedRevision": 1,
		"authenticationCredentialEnvelope": bson.M{}, "messagingCredentialEnvelope": bson.M{},
		"publicClient": bson.M{
			"apiKey": "test", "authDomain": "test.invalid", "messagingSenderId": "test",
			"appId": "test", "vapidKey": "test",
		},
	}
	return bson.M{
		"_id": "deployment-configuration", "schemaVersion": "1.6.1", "version": 1, "firebase": firebase, "integration": bson.M{}, "payment": bson.M{},
		"privacyContact": bson.M{}, "socialLinks": bson.A{},
		"branding": bson.M{"productName": "Test", "homeLabel": "Home", "logoUrl": "", "revision": 1},
	}
}

func TestPublicDeploymentInterfaceModeSwitch(t *testing.T) {
	row := deploymentRow()
	for _, payments := range []bool{false, true} {
		for _, value := range []any{nil, "false", false, true} {
			if value == nil {
				delete(row, "interfaceModeSwitchEnabled")
			} else {
				row["interfaceModeSwitchEnabled"] = value
			}
			public, ok := publicDeployment(row, payments)
			enabled, present := public["interfaceModeSwitchEnabled"]
			want, configured := value.(bool)
			if !ok || present != configured || configured && enabled != want {
				t.Errorf("payments=%v, configured=%v: got %v, present=%v", payments, value, enabled, present)
			}
		}
	}
}

func TestPublicDeploymentSchemaAndFirebase(t *testing.T) {
	row := deploymentRow()
	firebase := row["firebase"].(bson.M)
	for _, schema := range []string{"1.6.0", "1.6.1", "1.6.2", "1.6.10", "1.10.0"} {
		row["schemaVersion"] = schema
		for _, payments := range []bool{false, true} {
			public, ok := publicDeployment(row, payments)
			if !ok || public["firebaseMessagingConfigured"] != true {
				t.Errorf("schema %s, payments %v: active Firebase configuration rejected", schema, payments)
			}
		}
	}
	for _, invalid := range []any{nil, 5, "", "1.5.2", "1.6", "1.6.01", "1.6.3-invalid", "1.6.3+build", "2.0.0"} {
		row["schemaVersion"] = invalid
		if _, ok := publicDeployment(row, true); ok {
			t.Errorf("accepted unsupported schema %v", invalid)
		}
	}
	row["schemaVersion"] = "1.6.1"
	firebase["authenticationTestedRevision"] = 0
	if _, ok := publicDeployment(row, true); ok {
		t.Error("accepted a stale Firebase authentication test")
	}
}

func TestDeploymentRequiresCompletePublicFields(t *testing.T) {
	for _, tc := range []struct {
		section, key string
		bad          any
	}{
		{"", "version", nil}, {"", "privacyContact", nil}, {"", "integration", nil}, {"", "socialLinks", nil},
		{"firebase", "projectId", nil}, {"firebase", "revision", int64(-1)},
		{"branding", "productName", ""}, {"branding", "homeLabel", " "}, {"branding", "logoUrl", nil},
		{"branding", "revision", nil}, {"branding", "revision", int32(-1)}, {"branding", "logoCharacterIndex", -2}, {"branding", "logoCharacterIndex", 4},
	} {
		row := deploymentRow()
		group := row
		if tc.section != "" {
			group = row[tc.section].(bson.M)
		}
		group[tc.key] = tc.bad
		if _, ok := publicDeployment(row, false); ok {
			t.Error(tc)
		}
	}
	for _, tc := range []struct {
		owner, mail string
		valid       bool
	}{
		{"Example", "privacy@example.org", true}, {"Example", "", false}, {"", "privacy@example.org", false},
		{"Example", "PRIVACY@example.org", false}, {"Example", "invalid", false}, {"Example ", "privacy@example.org", false},
		{"Example", " privacy@example.org", false}, {"A\nB", "privacy@example.org", false}, {strings.Repeat("x", 161), "privacy@example.org", false},
		{"Example", strings.Repeat("x", 255) + "@example.org", false},
	} {
		row := deploymentRow()
		row["privacyContact"] = bson.M{"dataControllerName": tc.owner, "privacyContactEmail": tc.mail}
		if _, ok := publicDeployment(row, false); ok != tc.valid {
			t.Error(tc)
		}
	}
	for _, missing := range []string{"providerId", "publicBaseUrl", "credentialMask", "merchantAccount", "payment"} {
		row := deploymentRow()
		payment := bson.M{"providerId": "barion", "publicBaseUrl": "https://shop.example", "credentialMask": "••••", "credentialEnvelope": bson.M{}, "merchantAccount": "a@b.example"}
		row["payment"] = payment
		if _, ok := publicDeployment(row, true); !ok {
			t.Fatal("complete provider")
		}
		delete(row, missing)
		delete(payment, missing)
		if _, ok := publicDeployment(row, true); ok {
			t.Error(missing)
		}
		if _, ok := publicDeployment(row, false); !ok {
			t.Error("payment required when disabled")
		}
	}
}

func TestDeploymentSocialLinks(t *testing.T) {
	first := bson.M{"provider": "Site", "label": "Visit", "url": "https://site.test"}
	items, ok := links(bson.A{first})
	if !ok || items[0]["provider"] != "site" || items[0]["handle"] != nil {
		t.Fatal(items)
	}
	for _, tc := range []struct{ key, invalid string }{
		{"provider", "site"}, {"provider", "bad name"}, {"url", "https://site.test"}, {"url", "http://other.test"},
		{"url", "https://user@other.test"}, {"url", "https:///a"}, {"url", "%zz"}, {"label", " "},
		{"icon", "embedded\nnewline"}, {"handle", strings.Repeat("x", 81)},
	} {
		row := bson.M{"provider": "other", "label": "Another", "url": "https://other.test", "icon": "icon", "handle": "name"}
		row[tc.key] = tc.invalid
		if _, ok := links(bson.A{first, row}); ok {
			t.Error(tc)
		}
	}
}
