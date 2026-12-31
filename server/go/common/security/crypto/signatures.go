package crypto

import (
	"bytes"
	"crypto/ed25519"
	"crypto/sha256"
	"crypto/x509"
	"encoding/base64"
	"encoding/hex"
	"encoding/pem"
	"errors"
	"regexp"
	"strings"
	"time"
)

func Canonical(allowEmpty bool, values ...string) ([]byte, error) {
	var out bytes.Buffer
	for _, s := range values {
		if !allowEmpty && s == "" || strings.ContainsAny(s, "\r\n") {
			return nil, errors.New("invalid canonical field")
		}
		out.WriteString(s)
		out.WriteByte('\n')
	}
	return out.Bytes(), nil
}

func SHA256(data []byte) string {
	b := sha256.Sum256(data)
	return "sha256:" + hex.EncodeToString(b[:])
}

var hashPattern = regexp.MustCompile(`^sha256:[0-9a-f]{64}$`)

func ValidHash(s string) bool { return hashPattern.MatchString(s) }
func UTCTimestamp(value string) (time.Time, error) {
	if !strings.HasSuffix(value, "Z") {
		return time.Time{}, errors.New("expected UTC timestamp")
	}
	return time.Parse(time.RFC3339Nano, value)
}

func StandardBase64(value string) ([]byte, error) {
	decoded, err := base64.StdEncoding.Strict().DecodeString(value)
	if err != nil || value == "" || base64.StdEncoding.EncodeToString(decoded) != value {
		return nil, errors.New("noncanonical base64")
	}
	return decoded, nil
}

func PublicKey(data []byte) (ed25519.PublicKey, error) {
	invalid := errors.New("invalid Ed25519 SPKI key")
	if bytes.HasPrefix(bytes.TrimSpace(data), []byte("-----BEGIN PUBLIC KEY-----")) {
		block, rest := pem.Decode(bytes.TrimSpace(data))
		if block == nil || block.Type != "PUBLIC KEY" || len(block.Headers) != 0 || len(rest) != 0 {
			return nil, invalid
		}
		data = block.Bytes
	}
	parsed, err := x509.ParsePKIXPublicKey(data)
	key, ok := parsed.(ed25519.PublicKey)
	if err != nil || !ok || !matchesSPKI(key, data) {
		return nil, invalid
	}
	return key, nil
}

func matchesSPKI(key any, data []byte) bool {
	encoded, err := x509.MarshalPKIXPublicKey(key)
	return err == nil && bytes.Equal(encoded, data)
}

func VerifyBase64(key ed25519.PublicKey, message []byte, signature string) (bool, error) {
	b, err := StandardBase64(signature)
	if err != nil || len(b) != ed25519.SignatureSize || len(key) != ed25519.PublicKeySize {
		return false, errors.New("invalid key or signature length")
	}
	return ed25519.Verify(key, message, b), nil
}
