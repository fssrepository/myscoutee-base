package transport

import (
	"crypto"
	"crypto/rand"
	"crypto/rsa"
	"crypto/sha256"
	"crypto/x509"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"os"
	"strings"
	"time"

	support "github.com/fssrepository/myscoutee-base/server/go/common/transport"
	"github.com/fssrepository/myscoutee-base/server/go/common/util"
	"github.com/fssrepository/myscoutee-base/server/go/domain/accounts/service"
)

const issuer = "myscoutee:accounts:delegation:v1"

type Claims struct {
	Issuer       string       `json:"iss"`
	Subject      string       `json:"sub"`
	Audience     []string     `json:"aud"`
	Issued       int64        `json:"iat"`
	NotBefore    int64        `json:"nbf"`
	Expires      int64        `json:"exp"`
	ID           string       `json:"jti"`
	Account      *string      `json:"account"`
	Workspace    *string      `json:"workspace"`
	HasAccount   *bool        `json:"account_present"`
	HasWorkspace *bool        `json:"workspace_present"`
	Version      int          `json:"authority_version"`
	Email        *string      `json:"email"`
	Authorities  []string     `json:"authorities"`
	Mode         support.Mode `json:"mode"`
	Method       string       `json:"method"`
	Path         string       `json:"path"`
	Body         string       `json:"body_sha256"`
}

func (Claims) String() string { return "Claims[redacted]" }

func validClaims(c Claims) bool {
	if !id(c.Subject) || !c.Mode.Valid() || c.Version != 1 || c.Account == nil || c.Workspace == nil || c.HasAccount == nil || c.HasWorkspace == nil ||
		!*c.HasAccount && *c.Account != "" || !*c.HasWorkspace && *c.Workspace != "" ||
		util.Length(*c.Account) > 512 || util.Length(*c.Workspace) > 512 || c.Email == nil || util.Length(*c.Email) > 512 || c.Authorities == nil || len(c.Authorities) > 64 {
		return false
	}
	for _, a := range c.Authorities {
		if strings.TrimSpace(a) == "" || util.Length(a) > 256 {
			return false
		}
	}
	return true
}

type Verifier struct{ key *rsa.PublicKey }
type Issuer struct {
	Verifier
	key     crypto.Signer
	clients map[string]ClientPolicy
}

func NewVerifier() (*Verifier, error) {
	der, err := base64.StdEncoding.DecodeString(os.Getenv("MYSCOUTEE_DELEGATION_PUBLIC_KEY"))
	if err != nil {
		return nil, support.ErrInvalid
	}
	v, err := x509.ParsePKIXPublicKey(der)
	key, ok := v.(*rsa.PublicKey)
	if err != nil || !ok || key.N.BitLen() < 2048 {
		return nil, support.ErrInvalid
	}
	return &Verifier{key}, nil
}
func NewIssuer() (*Issuer, error) {
	v, err := NewVerifier()
	if err != nil {
		return nil, err
	}
	der, err := base64.StdEncoding.DecodeString(os.Getenv("MYSCOUTEE_DELEGATION_PRIVATE_KEY"))
	if err != nil {
		return nil, support.ErrInvalid
	}
	parsed, err := x509.ParsePKCS8PrivateKey(der)
	key, ok := parsed.(*rsa.PrivateKey)
	if err != nil || !ok || !key.PublicKey.Equal(v.key) {
		return nil, support.ErrInvalid
	}
	var clients map[string]ClientPolicy
	if json.Unmarshal([]byte(os.Getenv("MYSCOUTEE_DELEGATION_CLIENTS_JSON")), &clients) != nil || len(clients) == 0 {
		return nil, support.ErrInvalid
	}
	for _, p := range clients {
		if !p.Valid() {
			return nil, support.ErrInvalid
		}
	}
	return &Issuer{*v, key, clients}, nil
}
func bodyDigest(body []byte) string { v := sha256.Sum256(body); return hex.EncodeToString(v[:]) }
func (i Issuer) issue(p *service.Principal, mode support.Mode, op Operation, body []byte) (string, error) {
	now := time.Now().Unix()
	account, hasAccount := p.User["accountUserId"].(string)
	workspace, hasWorkspace := p.User["workspaceGroupId"].(string)
	return i.encode(Claims{Subject: p.UserID, Account: &account, Workspace: &workspace, HasAccount: &hasAccount, HasWorkspace: &hasWorkspace, Version: 1, Email: &p.Email, Authorities: p.Authorities, Mode: mode, Expires: now + 30}, now, op, bodyDigest(body))
}
func (i Issuer) encode(c Claims, now int64, op Operation, digest string) (string, error) {
	if !validClaims(c) || c.Expires <= now || c.Expires > now+30 {
		return "", support.ErrInvalid
	}
	c.Issuer = issuer
	c.Audience = []string{op.Audience}
	c.Method, c.Path, c.Body = op.Method, op.Path, digest
	c.Issued, c.NotBefore = now, now
	c.ID = rand.Text()
	return i.signClaims(json.Marshal(c))
}

func (i Issuer) signClaims(raw []byte, err error) (string, error) {
	if err != nil {
		return "", err
	}
	enc := base64.RawURLEncoding
	input := enc.EncodeToString([]byte(`{"alg":"RS256","typ":"JWT"}`)) + "." + enc.EncodeToString(raw)
	h := sha256.Sum256([]byte(input))
	sig, err := i.key.Sign(rand.Reader, h[:], crypto.SHA256)
	if err != nil {
		return "", err
	}
	token := input + "." + enc.EncodeToString(sig)
	if len(token) > 8192 {
		return "", support.ErrInvalid
	}
	return token, nil
}
func (v Verifier) verify(token string, mode support.Mode, op Operation, body []byte) (Claims, error) {
	bad := func() (Claims, error) { return Claims{}, support.ErrInvalid }
	if len(token) > 8192 {
		return bad()
	}
	header, tail, ok := strings.Cut(token, ".")
	payload, signature, last := strings.Cut(tail, ".")
	if !ok || !last {
		return bad()
	}
	enc := base64.RawURLEncoding.Strict()
	meta, err := enc.DecodeString(header)
	var h struct {
		Alg string `json:"alg"`
	}
	if err != nil || json.Unmarshal(meta, &h) != nil || h.Alg != "RS256" {
		return bad()
	}
	sig, err := enc.DecodeString(signature)
	sum := sha256.Sum256([]byte(header + "." + payload))
	if err != nil || rsa.VerifyPKCS1v15(v.key, crypto.SHA256, sum[:], sig) != nil {
		return bad()
	}
	return decodeClaims(payload, mode, op, body, time.Now().Unix())
}

func decodeClaims(payload string, mode support.Mode, op Operation, body []byte, now int64) (Claims, error) {
	var c Claims
	data, err := base64.RawURLEncoding.Strict().DecodeString(payload)
	if err != nil || json.Unmarshal(data, &c) != nil || !validClaims(c) || c.Issuer != issuer || len(c.Audience) != 1 || c.Audience[0] != op.Audience ||
		c.Method != op.Method || c.Path != op.Path || c.Mode != mode || c.Body != bodyDigest(body) || c.ID == "" || c.Issued <= 0 || c.NotBefore <= 0 || c.Issued > now+2 || c.NotBefore > now+2 || c.Expires <= now || c.Expires > c.Issued+30 {
		return Claims{}, support.ErrInvalid
	}
	return c, nil
}
