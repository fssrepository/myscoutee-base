package firebase

import (
	"crypto"
	"crypto/rand"
	"crypto/rsa"
	"crypto/sha256"
	"crypto/x509"
	"encoding/base64"
	"encoding/json"
	"encoding/pem"
	"math/big"
	"net/http"
	"strings"
	"testing"
	"time"

	"github.com/fssrepository/myscoutee-base/server/go/internal/testhttp"
)

func TestFirebaseSignedSessionAndCertificateCache(t *testing.T) {
	key, err := rsa.GenerateKey(rand.Reader, 2048)
	if err != nil {
		t.Fatal(err)
	}
	now := time.Now()
	cert := &x509.Certificate{SerialNumber: big.NewInt(1), NotBefore: now.Add(-time.Hour), NotAfter: now.Add(time.Hour)}
	der, err := x509.CreateCertificate(rand.Reader, cert, cert, &key.PublicKey, key)
	if err != nil {
		t.Fatal(err)
	}
	keys, err := json.Marshal(map[string]string{"active": string(pem.EncodeToMemory(&pem.Block{Type: "CERTIFICATE", Bytes: der})), "unused": "invalid"})
	if err != nil {
		t.Fatal(err)
	}
	requests := 0
	previous := http.DefaultTransport
	t.Cleanup(func() { http.DefaultTransport = previous })
	http.DefaultTransport = testhttp.Transport(func(r *http.Request) (*http.Response, error) {
		if r.Method != "GET" || r.URL.String() != certEndpoint {
			t.Fatal(r.URL.Path)
		}
		requests++
		if requests > 1 {
			return testhttp.JSON(503, "{}"), nil
		}
		res := testhttp.JSON(200, string(keys))
		res.Header.Set("Cache-Control", "public, max-age=3600")
		return res, nil
	})
	sign := func(kid, field string, value any) string {
		t.Helper()
		claims := map[string]any{"sub": "member", "aud": "project", "iss": "https://securetoken.google.com/project", "exp": now.Add(time.Hour).Unix(), "iat": now.Unix(), "auth_time": now.Unix(), "email_verified": true, "email": "user@example.org", "firebase": map[string]any{"identities": map[string]any{"google.com": []any{nil, "account-id"}}}}
		if field != "" {
			claims[field] = value
		}
		body, err := json.Marshal(claims)
		if err != nil {
			t.Fatal(err)
		}
		encode := base64.RawURLEncoding.EncodeToString
		prefix := encode([]byte(`{"alg":"RS256","kid":"`+kid+`"}`)) + "." + encode(body)
		digest := sha256.Sum256([]byte(prefix))
		sig, err := rsa.SignPKCS1v15(rand.Reader, key, crypto.SHA256, digest[:])
		if err != nil {
			t.Fatal(err)
		}
		return prefix + "." + encode(sig)
	}
	v := &FirebaseVerifier{ProjectID: "project"}
	token := sign("active", "", nil)
	user, err := v.Verify(t.Context(), token)
	if err != nil || user.UID != "member" || !user.EmailVerified || user.GoogleID() != "account-id" || user.FacebookID() != "" {
		t.Fatal("identity verification", err)
	}
	future := now.Add(time.Hour).Unix()
	for field, value := range map[string]any{"aud": "other", "iss": "https://example.org", "sub": strings.Repeat("x", 129), "exp": now.Add(-time.Minute).Unix(), "iat": future, "auth_time": future} {
		if u, err := v.Verify(t.Context(), sign("active", field, value)); u != nil || err != ErrInvalidFirebaseToken {
			t.Fatal("accepted invalid", field)
		}
	}
	for _, invalid := range []string{"", "x.y.z", sign("unknown", "", nil), token[:strings.LastIndex(token, ".")] + ".AA"} {
		if u, err := v.Verify(t.Context(), invalid); u != nil || err != ErrInvalidFirebaseToken {
			t.Fatal("invalid token accepted")
		}
	}
	if requests != 1 {
		t.Fatal("certificates not cached")
	}
	v.expires = now.Add(-time.Second)
	if u, err := v.Verify(t.Context(), token); u != nil || err != ErrInvalidFirebaseToken || requests != 2 {
		t.Fatal("used stale certificate after refresh failure")
	}
}
