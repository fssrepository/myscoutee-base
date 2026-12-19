package service

import (
	"encoding/json"
	"go.mongodb.org/mongo-driver/v2/bson"
	"testing"
)

func TestConfigurationChanges(t *testing.T) {
	var update ConfigurationUpdate
	if err := json.Unmarshal([]byte(`{"adminEmails":["Test@example.org","test@example.org"],"socialLinks":[],"branding":{"productName":"Å😀","logoCharacterIndex":1,"logoUrl":""},"payment":{"providerId":"barion"},"firebase":{"authDomain":"EXAMPLE.ORG"}}`), &update); err != nil {
		t.Fatal(err)
	}
	admins, _, valid := update.Normalize()
	if !valid || len(admins) != 1 || admins[0] != "test@example.org" {
		t.Fatal(admins)
	}
	f := bson.M{"revision": int64(4), "active": true, "authenticationTestedRevision": int64(4), "messagingTestedRevision": int64(4)}
	p := bson.M{"providerId": "stripe", "credentialEnvelope": bson.M{}, "credentialMask": "••••1234"}
	row := bson.M{"branding": bson.M{"homeLabel": "Home", "revision": int64(2)}, "firebase": f, "payment": p}
	if code := update.Apply(row, []bson.M{{"id": "barion"}}, false, nil); code != 200 {
		t.Fatal(code)
	}
	if p["credentialEnvelope"] != nil || p["credentialMask"] != nil || p["providerId"] != "barion" {
		t.Fatal("old provider credential retained")
	}
	if f["active"] != false || f["revision"] != int64(5) || f["authenticationTestedRevision"] != nil || f["messagingTestedRevision"] != nil {
		t.Fatal("stale capability proof")
	}
	f["active"] = true
	if update.applyFirebase(f) != 200 || f["active"] != true || f["revision"] != int64(5) {
		t.Fatal("unchanged client invalidated")
	}
	if _, ok := baseURL("https://example.org/a/%2e%2e/b"); ok {
		t.Fatal("traversal accepted")
	}
}
