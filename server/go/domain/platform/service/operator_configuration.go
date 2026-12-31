package service

import (
	"context"
	"strings"

	"github.com/fssrepository/myscoutee-base/server/go/common/util"
	"github.com/fssrepository/myscoutee-base/server/go/domain/platform/dto"
	"go.mongodb.org/mongo-driver/v2/bson"
)

func envelope(row bson.M) dto.EncryptedSecret {
	return dto.EncryptedSecret{Algorithm: firebaseText(row, "algorithm"), KeyID: firebaseText(row, "keyId"), Nonce: firebaseText(row, "nonce"), Ciphertext: firebaseText(row, "ciphertext")}
}

func ConfigurationGap(row bson.M, payments bool) string {
	key := masterKey()
	defer clear(key)
	if len(key) != 32 {
		return "Operator configuration master key is unavailable."
	}
	secrets := DeploymentSecrets{}
	if payments {
		payment, _ := row["payment"].(bson.M)
		if payment["credentialEnvelope"] != nil {
			e, _ := payment["credentialEnvelope"].(bson.M)
			if !secrets.Verify("payment-credential/"+strings.ToLower(firebaseText(payment, "providerId")), envelope(e)) {
				return "Unable to verify the configured deployment secret."
			}
		}
	}
	f, _ := row["firebase"].(bson.M)
	for _, kind := range []string{"authentication", "messaging"} {
		if f[kind+"CredentialEnvelope"] != nil {
			e, _ := f[kind+"CredentialEnvelope"].(bson.M)
			if !secrets.Verify("firebase-"+kind+"-credential", envelope(e)) {
				return "Unable to verify the configured deployment secret."
			}
		}
	}
	return ""
}

type ConfigurationTest struct {
	Kind        string `json:"kind"`
	Destination string `json:"destinationToken"`
	Token       string `json:"browserReadinessToken"`
	Revision    *int64 `json:"browserConfigurationRevision"`
	AppID       string `json:"browserAppId"`
}

func (t ConfigurationTest) Valid() bool {
	return (t.Kind == "FIREBASE_AUTHENTICATION" || t.Kind == "FIREBASE_MESSAGING") && util.Length(t.Destination) <= 4096 && util.Length(t.Token) <= 4096 && util.Length(t.AppID) <= 256
}

type firebaseFactory func(string, []byte) (*Firebase, error)

func (t ConfigurationTest) run(ctx context.Context, f bson.M, kind, title string, create firebaseFactory) (bool, string) {
	web, _ := f["publicClient"].(bson.M)
	if kind == "messaging" && (strings.TrimSpace(t.Token) == "" || t.Revision == nil || *t.Revision != firebaseNumber(f["revision"]) || strings.TrimSpace(t.AppID) == "" || strings.TrimSpace(t.AppID) != web["appId"]) {
		return false, "operator.configuration.firebase.test.messaging.proof"
	}
	raw, _ := f[kind+"CredentialEnvelope"].(bson.M)
	credential, err := openSecret("firebase-"+kind+"-credential", envelope(raw))
	defer clear(credential)
	if err == nil {
		var client *Firebase
		client, err = create(firebaseText(f, "projectId"), credential)
		if err == nil {
			config := WebConfiguration{APIKey: firebaseText(web, "apiKey"), AuthDomain: firebaseText(web, "authDomain"), StorageBucket: firebaseText(web, "storageBucket"), MessagingSenderID: firebaseText(web, "messagingSenderId"), AppID: firebaseText(web, "appId"), MeasurementID: firebaseText(web, "measurementId"), VAPIDKey: firebaseText(web, "vapidKey")}
			if kind == "messaging" {
				err = client.SendTestMessage(ctx, config, strings.TrimSpace(t.Token), strings.TrimSpace(t.Destination), title)
			} else {
				err = client.TestAuthentication(ctx, config)
			}
		}
	}
	if kind == "messaging" {
		if err != nil {
			return false, "operator.configuration.firebase.test.messaging.failed"
		}
		return true, "operator.configuration.firebase.test.messaging.success"
	}
	if err != nil {
		return false, "operator.configuration.firebase.test.authentication.failed"
	}
	return true, "operator.configuration.firebase.test.authentication.success"
}

func (t ConfigurationTest) Check(ctx context.Context, f bson.M, title, now string, demo bool) (bson.M, bool) {
	return t.check(ctx, f, title, now, demo, NewFirebase)
}

func (t ConfigurationTest) check(ctx context.Context, f bson.M, title, now string, demo bool, create firebaseFactory) (bson.M, bool) {
	result := bson.M{"kind": t.Kind, "success": false, "message": "operator.configuration.firebase.test.demo", "testedAt": now, "firebase": nil}
	if demo {
		return result, false
	}
	kind := "authentication"
	if t.Kind == "FIREBASE_MESSAGING" {
		kind = "messaging"
	}
	if firebaseText(f, "projectId") == "" || f[kind+"CredentialEnvelope"] == nil {
		result["message"] = "operator.configuration.firebase.test." + kind + ".unavailable"
		return result, false
	}
	ok, message := t.run(ctx, f, kind, title, create)
	result["success"], result["message"] = ok, message
	if ok {
		f[kind+"TestedRevision"], f[kind+"TestedAt"] = firebaseNumber(f["revision"]), now
	} else {
		f[kind+"TestedRevision"], f[kind+"TestedAt"] = nil, nil
		f["active"], f["activatedAt"] = false, nil
	}
	return result, true
}
