package transport

import (
	"crypto/rand"
	"crypto/rsa"
	"crypto/x509"
	"encoding/base64"
	"encoding/json"
	"errors"
	"slices"
	"strings"
	"testing"
	"time"

	support "github.com/fssrepository/myscoutee-base/server/go/common/transport"
	access "github.com/fssrepository/myscoutee-base/server/go/domain/access/transport"
	"github.com/fssrepository/myscoutee-base/server/go/domain/accounts/api"
	"github.com/fssrepository/myscoutee-base/server/go/domain/accounts/service"
)

func delegationKeys(t *testing.T) string {
	t.Helper()
	key, err := rsa.GenerateKey(rand.Reader, 2048)
	if err != nil {
		t.Fatal(err)
	}
	public, err := x509.MarshalPKIXPublicKey(&key.PublicKey)
	if err != nil {
		t.Fatal(err)
	}
	private, err := x509.MarshalPKCS8PrivateKey(key)
	if err != nil {
		t.Fatal(err)
	}
	token := strings.Repeat("x", 43)
	policy := map[string]ClientPolicy{"chat": {Token: token, Audiences: []string{access.Audience("chat")}, Operations: []Operation{deviceOperation(Register), deviceOperation(Remove)}}}
	raw, err := json.Marshal(policy)
	if err != nil {
		t.Fatal(err)
	}
	t.Setenv("MYSCOUTEE_DELEGATION_PUBLIC_KEY", base64.StdEncoding.EncodeToString(public))
	t.Setenv("MYSCOUTEE_DELEGATION_PRIVATE_KEY", base64.StdEncoding.EncodeToString(private))
	t.Setenv("MYSCOUTEE_DELEGATION_CLIENTS_JSON", string(raw))
	t.Setenv("MYSCOUTEE_DELEGATION_ALLOW_INSECURE_HTTP", "true")
	t.Setenv("MYSCOUTEE_DELEGATION_CLIENT_TOKEN", token)
	return token
}
func accountClient(t *testing.T, url, token string) *support.Client {
	t.Helper()
	client, err := support.NewClient(url, token, true, time.Second, 3*time.Second)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(client.Close)
	return client
}
func TestActorDelegationBindsOperationBodyAndRealm(t *testing.T) {
	delegationKeys(t)
	issuer, err := NewIssuer()
	if err != nil {
		t.Fatal(err)
	}
	p := &service.Principal{AuthenticatedActor: api.AuthenticatedActor{UserID: "member", Authorities: []string{"U", "O"}}}
	op := deviceOperation(Register)
	body := []byte("original")
	token, err := issuer.issue(p, support.Real, op, body)
	if err != nil {
		t.Fatal(err)
	}
	claims, err := issuer.verify(token, support.Real, op, body)
	if err != nil || claims.Subject != "member" || claims.Expires-claims.Issued != 30 || !slices.Equal(claims.Authorities, p.Authorities) {
		t.Fatal(claims, err)
	}
	for _, tc := range []struct {
		name      string
		mode      support.Mode
		operation Operation
		body      []byte
	}{
		{"different body", support.Real, op, []byte("other")}, {"different operation", support.Real, deviceOperation(Remove), body}, {"different realm", support.Demo, op, body},
	} {
		t.Run(tc.name, func(t *testing.T) {
			if _, err := issuer.verify(token, tc.mode, tc.operation, tc.body); !errors.Is(err, support.ErrInvalid) {
				t.Fatal("accepted out-of-scope authorization")
			}
		})
	}
}
