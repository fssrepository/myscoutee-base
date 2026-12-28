package controller

import (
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

func TestPublicDeploymentWorkspaceTypes(t *testing.T) {
	row := deploymentRow()
	row["enabledWorkspaceTypes"] = bson.A{"work"}
	public, ok := publicDeployment(row, true)
	if !ok || public["enabledWorkspaceTypes"].([]string)[0] != "work" {
		t.Fatal(public)
	}
	for _, invalid := range []bson.A{{}, {bson.M{"private": true}}} {
		row["enabledWorkspaceTypes"] = invalid
		if _, ok := publicDeployment(row, true); ok {
			t.Fatal(invalid)
		}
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
