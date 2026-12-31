package transport

import (
	"crypto"
	"crypto/ed25519"
	"crypto/rand"
	"crypto/rsa"
	"crypto/x509"
	"encoding/base64"
	"encoding/json"
	"errors"
	"io"
	"math/big"
	"net/http"
	"os"
	"strings"
	"testing"
	"time"

	"github.com/fssrepository/myscoutee-base/server/go/common/bootstrap"
	support "github.com/fssrepository/myscoutee-base/server/go/common/transport"
)

func TestDelegationConfigurationFailsClosed(t *testing.T) {
	delegationKeys(t)
	first := os.Getenv("MYSCOUTEE_DELEGATION_PRIVATE_KEY")
	delegationKeys(t)
	pub, priv, err := ed25519.GenerateKey(rand.Reader)
	if err != nil {
		t.Fatal(err)
	}
	der, err := x509.MarshalPKIXPublicKey(pub)
	if err != nil {
		t.Fatal(err)
	}
	private, err := x509.MarshalPKCS8PrivateKey(priv)
	if err != nil {
		t.Fatal(err)
	}
	for _, tc := range []struct{ key, value string }{
		{"PUBLIC_KEY", "!"}, {"PUBLIC_KEY", ""}, {"PUBLIC_KEY", base64.StdEncoding.EncodeToString(der)},
		{"PRIVATE_KEY", "!"}, {"PRIVATE_KEY", ""}, {"PRIVATE_KEY", first}, {"PRIVATE_KEY", base64.StdEncoding.EncodeToString(private)},
		{"CLIENTS_JSON", "{"}, {"CLIENTS_JSON", "{}"}, {"CLIENTS_JSON", `{"chat":{}}`},
		{"CLIENTS_JSON", `{"invalid client":{"token":"` + strings.Repeat("x", 43) + `","audiences":["chat"]}}`},
	} {
		t.Run(tc.key, func(t *testing.T) {
			t.Setenv("MYSCOUTEE_DELEGATION_"+tc.key, tc.value)
			if h, err := Owner(nil, nil); h != nil || !errors.Is(err, support.ErrInvalid) {
				t.Fatal(err)
			}
		})
	}
	t.Setenv("MYSCOUTEE_DELEGATION_URL", "invalid")
	if _, err := Consumer(t.Context(), "chat", nil); !errors.Is(err, support.ErrInvalid) {
		t.Fatal(err)
	}
	t.Setenv("MYSCOUTEE_REMOTE_ACCOUNT_DEVICES_COMMAND_TOKEN", "")
	if err := RegisterDeviceOwner(http.NewServeMux(), bootstrap.Databases{}); !errors.Is(err, support.ErrInvalid) {
		t.Fatal(err)
	}
	t.Setenv("MYSCOUTEE_DELEGATION_PUBLIC_KEY", "")
	if _, err := Consumer(t.Context(), "chat", nil); !errors.Is(err, support.ErrInvalid) {
		t.Fatal(err)
	}
	if err := RegisterDeviceOwner(http.NewServeMux(), bootstrap.Databases{}); !errors.Is(err, support.ErrInvalid) {
		t.Fatal(err)
	}
}

func TestClaimsRequireExplicitIdentityAndBoundedLifetime(t *testing.T) {
	delegationKeys(t)
	signer, err := NewIssuer()
	if err != nil {
		t.Fatal(err)
	}
	now := time.Now().Unix()
	good := Claims{Subject: "member", Mode: support.Real, Version: 1, Account: new(""), Workspace: new(""), HasAccount: new(false), HasWorkspace: new(false), Email: new(""), Authorities: []string{"U"}, Expires: now + 30}
	long := strings.Repeat("x", 513)
	for name, change := range map[string]func(*Claims){
		"subject":              func(c *Claims) { c.Subject = "" },
		"mode":                 func(c *Claims) { c.Mode = "other" },
		"version":              func(c *Claims) { c.Version = 2 },
		"account":              func(c *Claims) { c.Account = nil },
		"workspace":            func(c *Claims) { c.Workspace = nil },
		"account flag":         func(c *Claims) { c.HasAccount = nil },
		"workspace flag":       func(c *Claims) { c.HasWorkspace = nil },
		"unexpected account":   func(c *Claims) { c.Account = new("account") },
		"unexpected workspace": func(c *Claims) { c.Workspace = new("team") },
		"long account":         func(c *Claims) { c.Account = &long; c.HasAccount = new(true) },
		"long workspace":       func(c *Claims) { c.Workspace = &long; c.HasWorkspace = new(true) },
		"email":                func(c *Claims) { c.Email = nil },
		"long email":           func(c *Claims) { c.Email = &long },
		"authorities":          func(c *Claims) { c.Authorities = nil },
		"many authorities":     func(c *Claims) { c.Authorities = make([]string, 65) },
		"empty role":           func(c *Claims) { c.Authorities = []string{" "} },
		"long role":            func(c *Claims) { c.Authorities = []string{long} },
		"expired":              func(c *Claims) { c.Expires = now },
		"long lived":           func(c *Claims) { c.Expires = now + 31 },
		"oversized": func(c *Claims) {
			c.Authorities = make([]string, 64)
			for i := range c.Authorities {
				c.Authorities[i] = strings.Repeat("x", 128)
			}
		},
	} {
		t.Run(name, func(t *testing.T) {
			c := good
			change(&c)
			if token, err := signer.encode(c, now, deviceOperation(Register), bodyDigest(nil)); token != "" || !errors.Is(err, support.ErrInvalid) {
				t.Error("invalid claim accepted", err)
			}
		})
	}
	token, err := signer.encode(good, now, deviceOperation(Register), bodyDigest(nil))
	if err != nil {
		t.Fatal(err)
	}
	op := deviceOperation(Register)
	claims, err := signer.verify(token, support.Real, op, nil)
	if err != nil {
		t.Fatal(err)
	}
	for name, change := range map[string]func(*Claims){
		"identity":      func(c *Claims) { c.Subject = "" },
		"issuer":        func(c *Claims) { c.Issuer = "other" },
		"audience":      func(c *Claims) { c.Audience = nil },
		"id":            func(c *Claims) { c.ID = "" },
		"issued":        func(c *Claims) { c.Issued = 0 },
		"not before":    func(c *Claims) { c.NotBefore = 0 },
		"future issue":  func(c *Claims) { c.Issued = now + 3 },
		"future start":  func(c *Claims) { c.NotBefore = now + 3 },
		"expired":       func(c *Claims) { c.Expires = now },
		"long lifetime": func(c *Claims) { c.Expires = now + 31 },
	} {
		c := claims
		change(&c)
		raw, err := json.Marshal(c)
		if err != nil {
			t.Fatal(err)
		}
		if _, err := decodeClaims(base64.RawURLEncoding.EncodeToString(raw), support.Real, op, nil, now); err != support.ErrInvalid {
			t.Fatal(name, err)
		}
	}
	for _, raw := range []string{"!", "eA"} {
		if _, err := decodeClaims(raw, support.Real, op, nil, now); err != support.ErrInvalid {
			t.Fatal(raw, err)
		}
	}
	if got, err := signer.signClaims(nil, io.ErrUnexpectedEOF); got != "" || err != io.ErrUnexpectedEOF {
		t.Fatal("marshal failure ignored")
	}
	header, _, _ := strings.Cut(token, ".")
	for _, bad := range []string{strings.Repeat("x", 8193), "single", "two.parts", "!.x.y", "eA.x.y", "e30.x.y", header + ".x.!", header + ".x.eA"} {
		if _, err := signer.verify(bad, support.Real, deviceOperation(Register), nil); !errors.Is(err, support.ErrInvalid) {
			t.Fatal("invalid envelope accepted")
		}
	}
	for _, op := range []Operation{{"wrong", "POST", Register}, {DeviceAudience, "GET", Register}} {
		if _, err := signer.verify(token, support.Real, op, nil); !errors.Is(err, support.ErrInvalid) {
			t.Error("wrong operation accepted")
		}
	}
}

type failedSigner struct{ crypto.Signer }

func (failedSigner) Sign(io.Reader, []byte, crypto.SignerOpts) ([]byte, error) {
	return nil, io.ErrClosedPipe
}

func TestDelegationRejectsUndersizedPublicKey(t *testing.T) {
	raw, err := x509.MarshalPKIXPublicKey(&rsa.PublicKey{N: big.NewInt(17), E: 3})
	if err != nil {
		t.Fatal(err)
	}
	t.Setenv("MYSCOUTEE_DELEGATION_PUBLIC_KEY", base64.StdEncoding.EncodeToString(raw))
	if _, err := NewVerifier(); err != support.ErrInvalid {
		t.Fatal(err)
	}
}
