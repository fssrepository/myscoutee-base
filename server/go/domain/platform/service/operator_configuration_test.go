package service

import (
	"os"
	"path/filepath"
	"strings"
	"testing"

	"go.mongodb.org/mongo-driver/v2/bson"
)

func TestFirebaseConfigurationCheckInput(t *testing.T) {
	limit := strings.Repeat("😀", 2048)
	valid := ConfigurationTest{Kind: "FIREBASE_MESSAGING", Token: limit, Destination: limit, AppID: strings.Repeat("😀", 128)}
	if !valid.Valid() || !(ConfigurationTest{Kind: "FIREBASE_AUTHENTICATION"}).Valid() {
		t.Fatal("valid test refused")
	}
	for _, change := range []func(*ConfigurationTest){
		func(c *ConfigurationTest) { c.Kind = "unknown" },
		func(c *ConfigurationTest) { c.Destination += "a" },
		func(c *ConfigurationTest) { c.Token += "a" },
		func(c *ConfigurationTest) { c.AppID += "a" },
	} {
		c := valid
		change(&c)
		if c.Valid() {
			t.Error("accepted invalid test request")
		}
	}
}

func TestFirebaseConfigurationCheckInvalidatesOnlyAttemptedProof(t *testing.T) {
	path := filepath.Join(t.TempDir(), "master")
	t.Setenv("OPERATOR_CONFIGURATION_MASTER_KEY_PATH", path)
	if err := os.WriteFile(path, []byte(strings.Repeat("12", 32)), 0600); err != nil {
		t.Fatal(err)
	}
	const prefix = "operator.configuration.firebase.test."
	for _, kind := range []string{"authentication", "messaging"} {
		check := ConfigurationTest{Kind: "FIREBASE_" + strings.ToUpper(kind), Token: "browser", Revision: new(int64(2)), AppID: "app"}
		key := kind + "CredentialEnvelope"
		rev, at := kind+"TestedRevision", kind+"TestedAt"
		f := bson.M{"active": true, "activatedAt": "before", "revision": int32(2), rev: 2, at: "before", "publicClient": bson.M{"appId": "app"}}
		for _, tc := range []struct {
			demo    bool
			project string
			message string
		}{
			{true, "sample", "demo"},
			{false, "", kind + ".unavailable"},
			{false, "sample", kind + ".unavailable"},
		} {
			f["projectId"] = tc.project
			result, save := check.Check(t.Context(), f, "title", "now", tc.demo)
			if save || result["kind"] != check.Kind || result["message"] != prefix+tc.message || result["testedAt"] != "now" || f[rev] != 2 || f["active"] != true {
				t.Fatal(result)
			}
		}
		env, err := (DeploymentSecrets{}).Encrypt("firebase-"+kind+"-credential", "invalid account")
		if err != nil {
			t.Fatal(err)
		}
		f[key] = bson.M{"algorithm": env.Algorithm, "keyId": env.KeyID, "nonce": env.Nonce, "ciphertext": env.Ciphertext}
		result, save := check.Check(t.Context(), f, "title", "now", false)
		if !save || result["message"] != prefix+kind+".failed" || result["success"] != false || f["active"] != false || f["activatedAt"] != nil || f[rev] != nil || f[at] != nil || f[key] == nil {
			t.Fatal("stale capability proof", result)
		}
	}
}

func TestMessagingProofMustMatchCurrentBrowserAndRevision(t *testing.T) {
	f := bson.M{"projectId": "sample", "revision": int64(2), "publicClient": bson.M{"appId": "app"}, "messagingCredentialEnvelope": bson.M{}}
	for _, change := range []func(*ConfigurationTest){
		func(c *ConfigurationTest) { c.Token = " " },
		func(c *ConfigurationTest) { c.Revision = nil },
		func(c *ConfigurationTest) { c.Revision = new(int64(1)) },
		func(c *ConfigurationTest) { c.AppID = " " },
		func(c *ConfigurationTest) { c.AppID = "other" },
	} {
		c := ConfigurationTest{Kind: "FIREBASE_MESSAGING", Token: "browser", Revision: new(int64(2)), AppID: "app"}
		change(&c)
		f["active"], f["messagingTestedAt"], f["authenticationTestedAt"] = true, "old", "valid"
		result, save := c.Check(t.Context(), f, "title", "now", false)
		if !save || result["message"] != "operator.configuration.firebase.test.messaging.proof" || f["active"] != false || f["messagingTestedAt"] != nil || f["authenticationTestedAt"] != "valid" {
			t.Fatal(result)
		}
	}
}
