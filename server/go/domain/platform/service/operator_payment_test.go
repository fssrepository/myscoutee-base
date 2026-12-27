package service

import (
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/fssrepository/myscoutee-base/server/go/domain/platform/dto"
	"go.mongodb.org/mongo-driver/v2/bson"
)

func TestOperatorPaymentConfiguration(t *testing.T) {
	key := filepath.Join(t.TempDir(), "master")
	if err := os.WriteFile(key, []byte(strings.Repeat("12", 32)), 0600); err != nil {
		t.Fatal(err)
	}
	t.Setenv("OPERATOR_CONFIGURATION_MASTER_KEY_PATH", key)
	providers := []bson.M{{"id": "barion"}, {"id": "stripe"}}
	const shop = "https://shop.example/"
	for _, tc := range []struct {
		name, id, url, merchant string
		want                    int
	}{
		{"Stripe", "stripe", shop, "", 200}, {"Barion", "barion", shop, "shop@example.org", 200},
		{"unknown provider", "other", shop, "", 400}, {"missing public URL", "stripe", "", "", 400},
		{"insecure public URL", "stripe", "http://shop.example", "", 400},
		{"missing merchant", "barion", shop, "", 400}, {"invalid merchant", "barion", shop, "shop", 400},
		{"key without provider", "", shop, "", 400},
	} {
		t.Run(tc.name, func(t *testing.T) {
			payment := bson.M{}
			update := ConfigurationUpdate{Payment: map[string]*string{"providerId": &tc.id, "publicBaseUrl": &tc.url, "merchantAccount": &tc.merchant, "credential": new("operator-1234")}}
			code := update.applyPayment(payment, providers, false, nil)
			if code != tc.want {
				t.Fatalf("status %d", code)
			}
			if code != 200 {
				return
			}
			secret, ok := payment["credentialEnvelope"].(dto.EncryptedSecret)
			if !ok || payment["credential"] != nil || payment["credentialMask"] != "••••1234" || payment["publicBaseUrl"] != "https://shop.example" {
				t.Fatal("unsafe or malformed provider settings")
			}
			if value, err := (DeploymentSecrets{}).Decrypt("payment-credential/"+tc.id, secret); err != nil || value != "operator-1234" {
				t.Fatal("unreadable saved credential")
			}
			update.Payment["credential"] = nil
			if update.applyPayment(payment, providers, false, nil) != 200 || payment["credentialMask"] != "••••1234" {
				t.Fatal("saving unchanged provider cleared key")
			}
			update.Payment = map[string]*string{"providerId": new("")}
			if update.applyPayment(payment, providers, false, nil) != 200 {
				t.Fatal("cash only failed")
			}
			for _, field := range []string{"providerId", "merchantAccount", "publicBaseUrl", "credentialEnvelope", "credentialMask"} {
				if payment[field] != nil {
					t.Fatalf("cash only retained %s", field)
				}
			}
		})
	}
}
