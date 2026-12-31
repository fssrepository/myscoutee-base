package mapper

import (
	"encoding/json"
	"slices"
	"strings"
	"testing"

	"go.mongodb.org/mongo-driver/v2/bson"
)

func TestOperatorConfigurationExposesOnlyPublicFields(t *testing.T) {
	secret := bson.M{"ciphertext": "private-value"}
	firebase := bson.M{"publicClient": bson.M{"apiKey": "key", "authDomain": "app.test", "messagingSenderId": "12", "appId": "app", "vapidKey": "public", "other": secret}, "projectId": "project", "revision": int32(2), "authenticationTestedRevision": int64(2), "messagingTestedRevision": 2, "active": true, "authenticationCredentialEnvelope": secret, "messagingCredentialEnvelope": secret, "messagingTestedAt": " now "}
	payment := bson.M{"providerId": " stripe ", "credentialEnvelope": secret, "credentialMask": " **1234 "}
	row := bson.M{"firebase": firebase, "payment": payment, "integration": bson.M{"publicBaseUrl": " https://app.test ", "token": secret}}
	public := bson.M{"productName": "Sample", "unrelated": secret}
	view := OperatorConfiguration(row, public, []bson.M{{"id": "stripe"}}, []string{"admin"}, "")
	data, err := json.Marshal(view)
	if err != nil || strings.Contains(string(data), "private-value") {
		t.Fatal("private configuration exposed")
	}
	f := view["firebase"].(bson.M)
	if f["projectId"] != "project" || f["readyToActivate"] != true || f["active"] != true || f["messagingTestedAt"] != "now" || f["authenticationCredentialConfigured"] != true || f["messagingCredentialConfigured"] != true {
		t.Fatal("incorrect firebase capability")
	}
	p := view["payment"].(bson.M)
	if p["providerId"] != "stripe" || p["credentialMask"] != "**1234" || p["credentialConfigured"] != true || view["integration"].(bson.M)["publicBaseUrl"] != "https://app.test" || view["branding"].(bson.M)["productName"] != "Sample" || !slices.Equal(view["adminEmails"].([]string), []string{"admin"}) {
		t.Fatal("incorrect configuration metadata")
	}
	delete(payment, "credentialEnvelope")
	p = OperatorConfiguration(row, nil, []bson.M{}, nil, "")["payment"].(bson.M)
	if p["credentialConfigured"] != false || p["credentialMask"] != nil {
		t.Fatal("stale mask without credentials")
	}
	view = OperatorConfiguration(nil, nil, nil, nil, "offline")
	if _, ok := view["payment"]; ok || view["capability"] != "BACKEND_UNAVAILABLE" || view["unavailableReason"] != "offline" || view["adminEmails"].([]string) == nil || view["firebase"].(bson.M)["readyToActivate"] != false {
		t.Fatal(view)
	}
}
