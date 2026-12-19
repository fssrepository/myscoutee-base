package firebase

import (
	"context"
	"crypto"
	"crypto/rsa"
	"crypto/sha256"
	"crypto/x509"
	"encoding/base64"
	"encoding/json"
	"encoding/pem"
	"errors"
	"io"
	"net/http"
	"strconv"
	"strings"
	"sync"
	"time"
)

const certEndpoint = "https://www.googleapis.com/robot/v1/metadata/x509/securetoken@system.gserviceaccount.com"

var ErrInvalidFirebaseToken = errors.New("Invalid Firebase authentication token.")

type FirebaseCredential struct {
	UID           string `json:"sub"`
	Issuer        string `json:"iss"`
	Audience      string `json:"aud"`
	Email         string `json:"email"`
	EmailVerified bool   `json:"email_verified"`
	Name          string `json:"name"`
	Expires       int64  `json:"exp"`
	Issued        int64  `json:"iat"`
	AuthTime      int64  `json:"auth_time"`
	Firebase      struct {
		Identities map[string]any `json:"identities"`
	} `json:"firebase"`
}

func (c FirebaseCredential) Identity(provider string) string {
	values, _ := c.Firebase.Identities[provider].([]any)
	for _, v := range values {
		if s, ok := v.(string); ok {
			return s
		}
	}
	return ""
}

func (c FirebaseCredential) GoogleID() string   { return c.Identity("google.com") }
func (c FirebaseCredential) FacebookID() string { return c.Identity("facebook.com") }

type FirebaseVerifier struct {
	ProjectID string
	mu        sync.Mutex
	keys      map[string]*rsa.PublicKey
	expires   time.Time
}

func (c *FirebaseVerifier) key(ctx context.Context, id string) *rsa.PublicKey {
	c.mu.Lock()
	defer c.mu.Unlock()
	if time.Now().Before(c.expires) {
		return c.keys[id]
	}
	req, err := http.NewRequestWithContext(ctx, "GET", certEndpoint, nil)
	if err != nil {
		return nil
	}
	client := http.Client{Timeout: 10 * time.Second, CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse }}
	res, err := client.Do(req)
	if err != nil {
		return nil
	}
	defer res.Body.Close()
	var entries map[string]string
	if res.StatusCode != 200 || json.NewDecoder(io.LimitReader(res.Body, 65536)).Decode(&entries) != nil {
		return nil
	}
	keys := map[string]*rsa.PublicKey{}
	for kid, raw := range entries {
		block, _ := pem.Decode([]byte(raw))
		if block == nil {
			continue
		}
		cert, err := x509.ParseCertificate(block.Bytes)
		if err != nil {
			continue
		}
		if key, ok := cert.PublicKey.(*rsa.PublicKey); ok {
			keys[kid] = key
		}
	}
	var ttl int
	for directive := range strings.SplitSeq(res.Header.Get("Cache-Control"), ",") {
		if value, ok := strings.CutPrefix(strings.TrimSpace(directive), "max-age="); ok {
			ttl, _ = strconv.Atoi(value)
		}
	}
	c.keys = keys
	c.expires = time.Now().Add(time.Duration(max(0, min(ttl, 86400))) * time.Second)
	return keys[id]
}

func (c *FirebaseVerifier) Verify(ctx context.Context, token string) (*FirebaseCredential, error) {
	invalid := ErrInvalidFirebaseToken
	if c.ProjectID == "" || strings.Count(token, ".") != 2 {
		return nil, invalid
	}
	parts := strings.Split(token, ".")
	decode := base64.RawURLEncoding.Strict().DecodeString
	header, err := decode(parts[0])
	var meta struct{ Alg, Kid string }
	if err != nil || json.Unmarshal(header, &meta) != nil || meta.Alg != "RS256" || meta.Kid == "" {
		return nil, invalid
	}
	sig, err := decode(parts[2])
	if err != nil {
		return nil, invalid
	}
	key := c.key(ctx, meta.Kid)
	digest := sha256.Sum256([]byte(parts[0] + "." + parts[1]))
	if key == nil || rsa.VerifyPKCS1v15(key, crypto.SHA256, digest[:], sig) != nil {
		return nil, invalid
	}
	raw, err := decode(parts[1])
	var v FirebaseCredential
	now := time.Now().Unix()
	if err != nil || json.Unmarshal(raw, &v) != nil || v.UID == "" || len(v.UID) > 128 || v.Audience != c.ProjectID || v.Issuer != "https://securetoken.google.com/"+c.ProjectID || v.Expires <= now || v.Issued <= 0 || v.Issued > now || v.AuthTime > now {
		return nil, invalid
	}
	return &v, nil
}
