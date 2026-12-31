package crypto

import (
	"crypto/ed25519"
	"crypto/rand"
	"crypto/rsa"
	"crypto/x509"
	"encoding/base64"
	"encoding/pem"
	"testing"
)

func TestSignedCanonicalFields(t *testing.T) {
	for _, s := range []string{"", "one\ntwo", "one\rtwo"} {
		if _, err := Canonical(false, s); err == nil {
			t.Fatal("invalid field accepted")
		}
	}
	data, err := Canonical(true, "one", "")
	if err != nil || string(data) != "one\n\n" || !ValidHash(SHA256(data)) {
		t.Fatal(string(data), err)
	}
	if _, err := Canonical(false, "valid"); err != nil {
		t.Fatal(err)
	}
	for _, s := range []string{"", "!", "YQ==\n"} {
		if _, err := StandardBase64(s); err == nil {
			t.Fatal(s)
		}
	}
	if _, err := UTCTimestamp("2026-01-01"); err == nil {
		t.Fatal("missing UTC suffix")
	}
	if _, err := UTCTimestamp("2026-01-01T00:00:00Z"); err != nil {
		t.Fatal(err)
	}
}

func TestPublicKeyFormatsAndSignatureValidation(t *testing.T) {
	pub, key, err := ed25519.GenerateKey(rand.Reader)
	if err != nil {
		t.Fatal(err)
	}
	der, err := x509.MarshalPKIXPublicKey(pub)
	if err != nil {
		t.Fatal(err)
	}
	text := pem.EncodeToMemory(&pem.Block{Type: "PUBLIC KEY", Bytes: der})
	for _, data := range [][]byte{text, der} {
		if got, err := PublicKey(data); err != nil || !got.Equal(pub) {
			t.Fatal(err)
		}
	}
	other, err := rsa.GenerateKey(rand.Reader, 2048)
	if err != nil {
		t.Fatal(err)
	}
	foreign, err := x509.MarshalPKIXPublicKey(other.Public())
	if err != nil {
		t.Fatal(err)
	}
	withHeaders := pem.EncodeToMemory(&pem.Block{Type: "PUBLIC KEY", Bytes: der, Headers: map[string]string{"Label": "key"}})
	wrongType := pem.EncodeToMemory(&pem.Block{Type: "OTHER", Bytes: der})
	// An extra NULL inside the sequence can parse but is not canonical SPKI.
	noncanonical := append(append([]byte(nil), der...), 5, 0)
	noncanonical[1] += 2
	for _, data := range [][]byte{nil, noncanonical, foreign, []byte("-----BEGIN PUBLIC KEY-----"), append([]byte("-----BEGIN PUBLIC KEY-----\n"), wrongType...), withHeaders, append(text, 'x')} {
		if _, err := PublicKey(data); err == nil {
			t.Fatal("invalid key accepted")
		}
	}
	for _, v := range []any{nil, pub} {
		if matchesSPKI(v, foreign) {
			t.Fatal("mismatched SPKI accepted")
		}
	}
	message := []byte("sample")
	sig := base64.StdEncoding.EncodeToString(ed25519.Sign(key, message))
	if ok, err := VerifyBase64(pub, message, sig); err != nil || !ok {
		t.Fatal(err)
	}
	for _, tc := range []struct {
		key ed25519.PublicKey
		sig string
	}{{nil, sig}, {pub, "!"}, {pub, "YQ=="}} {
		if ok, err := VerifyBase64(tc.key, message, tc.sig); err == nil || ok {
			t.Fatal("invalid input accepted")
		}
	}
}
