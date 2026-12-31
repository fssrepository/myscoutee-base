package service

import (
	"bytes"
	"encoding/base64"
	"encoding/hex"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/fssrepository/myscoutee-base/server/go/domain/platform/api"
	"github.com/fssrepository/myscoutee-base/server/go/domain/platform/dto"
	"go.mongodb.org/mongo-driver/v2/bson"
)

func TestDeploymentKeyFormatsAndAvailability(t *testing.T) {
	dir := t.TempDir()
	path := filepath.Join(dir, "master")
	t.Setenv("OPERATOR_CONFIGURATION_MASTER_KEY_PATH", dir)
	if masterKey() != nil {
		t.Fatal("directory accepted")
	}
	t.Setenv("OPERATOR_CONFIGURATION_MASTER_KEY_PATH", path)
	if ConfigurationGap(nil, false) != "Operator configuration master key is unavailable." {
		t.Fatal("missing key not reported")
	}
	key := bytes.Repeat([]byte{0xf1}, 32)
	for _, encoded := range []string{string(key), hex.EncodeToString(key) + "\n", base64.StdEncoding.EncodeToString(key), base64.RawStdEncoding.EncodeToString(key)} {
		if err := os.WriteFile(path, []byte(encoded), 0600); err != nil {
			t.Fatal(err)
		}
		if got := masterKey(); !bytes.Equal(got, key) {
			t.Fatal("valid key rejected")
		}
	}
	for _, raw := range []string{"short!", "YQ==", strings.Repeat("x", 64), strings.Repeat("x", 4097)} {
		if err := os.WriteFile(path, []byte(raw), 0600); err != nil {
			t.Fatal(err)
		}
		if masterKey() != nil {
			t.Fatal("invalid key accepted")
		}
	}
}

func TestEmailEnvelopesAreBoundToPurposeAndKey(t *testing.T) {
	ctx := t.Context()
	s := DeploymentSecrets{}
	path := filepath.Join(t.TempDir(), "master")
	t.Setenv("OPERATOR_CONFIGURATION_MASTER_KEY_PATH", path)
	if err := os.WriteFile(path, []byte(strings.Repeat("12", 32)), 0600); err != nil {
		t.Fatal(err)
	}
	if got, err := s.DecryptEmailSecret(ctx, api.Provider, nil); got != nil || err != nil {
		t.Fatal("absent credential", err)
	}
	if got, err := s.EncryptEmailSecret(ctx, api.Provider, " "); got != nil || err == nil {
		t.Fatal("accepted empty secret")
	}
	if got, err := s.EncryptEmailSecret(ctx, "unknown", "value"); got != nil || err == nil {
		t.Fatal("accepted unknown purpose")
	}
	env, err := s.EncryptEmailSecret(ctx, api.Provider, "value")
	if err != nil {
		t.Fatal(err)
	}
	if got, err := s.DecryptEmailSecret(ctx, api.Provider, env); err != nil || got == nil || *got != "value" {
		t.Fatal("provider secret lost", err)
	}
	if got, err := s.DecryptEmailSecret(ctx, api.Unsubscribe, env); err == nil || got != nil {
		t.Fatal("cross-purpose read")
	}
	for name, change := range map[string]func(*dto.EncryptedSecret){
		"algorithm":           func(e *dto.EncryptedSecret) { e.Algorithm = "other" },
		"nonce encoding":      func(e *dto.EncryptedSecret) { e.Nonce = "!" },
		"nonce size":          func(e *dto.EncryptedSecret) { e.Nonce = "YQ==" },
		"ciphertext encoding": func(e *dto.EncryptedSecret) { e.Ciphertext = "!" },
		"ciphertext size":     func(e *dto.EncryptedSecret) { e.Ciphertext = "YQ==" },
		"modified ciphertext": func(e *dto.EncryptedSecret) { e.Ciphertext = base64.StdEncoding.EncodeToString(make([]byte, 21)) },
	} {
		bad := *env
		change(&bad)
		if s.Verify(api.Provider.AAD(), bad) {
			t.Error("accepted invalid", name)
		}
	}
	if err := os.WriteFile(path, []byte(strings.Repeat("34", 32)), 0600); err != nil {
		t.Fatal(err)
	}
	if s.Verify(api.Provider.AAD(), *env) {
		t.Fatal("verified with replacement key")
	}
	if err := os.Remove(path); err != nil {
		t.Fatal(err)
	}
	if s.Verify(api.Provider.AAD(), *env) {
		t.Fatal("verified without key")
	}
}

func TestOperatorCapabilityVerifiesOnlyConfiguredSecrets(t *testing.T) {
	path := filepath.Join(t.TempDir(), "master")
	t.Setenv("OPERATOR_CONFIGURATION_MASTER_KEY_PATH", path)
	if err := os.WriteFile(path, []byte(strings.Repeat("12", 32)), 0600); err != nil {
		t.Fatal(err)
	}
	credential := func(purpose string) bson.M {
		e, err := (DeploymentSecrets{}).Encrypt(purpose, "sample")
		if err != nil {
			t.Fatal(err)
		}
		return bson.M{"algorithm": e.Algorithm, "keyId": e.KeyID, "nonce": e.Nonce, "ciphertext": e.Ciphertext}
	}
	payment := bson.M{"providerId": " Stripe ", "credentialEnvelope": credential("payment-credential/stripe")}
	f := bson.M{"authenticationCredentialEnvelope": credential("firebase-authentication-credential"), "messagingCredentialEnvelope": credential("firebase-messaging-credential")}
	row := bson.M{"payment": payment, "firebase": f}
	if ConfigurationGap(nil, true) != "" || ConfigurationGap(row, true) != "" {
		t.Fatal("valid configuration blocked")
	}
	const invalid = "Unable to verify the configured deployment secret."
	payment["providerId"] = "other"
	if ConfigurationGap(row, true) != invalid || ConfigurationGap(row, false) != "" {
		t.Fatal("incorrect payment scope")
	}
	f["messagingCredentialEnvelope"] = f["authenticationCredentialEnvelope"]
	if ConfigurationGap(row, false) != invalid {
		t.Fatal("swapped firebase credentials")
	}
}
