package bootstrap

import (
	"context"
	"crypto/sha256"
	"errors"
	"fmt"
	"strings"
	"testing"
	"testing/synctest"
	"time"

	"github.com/fssrepository/myscoutee-base/server/go/domain/platform/config"
)

const provisionedEmail = "operator-000000000000000000000001@deployment.invalid"
const fixturePassword = "unit fixture only"

func fixtureBootstrap() *Bootstrap {
	return &Bootstrap{Config: &config.Runtime{
		OperatorUser: provisionedEmail, BootstrapEmail: provisionedEmail,
		PasswordSHA256: fmt.Sprintf("%x", sha256.Sum256([]byte(fixturePassword))),
	}}
}

func TestBootstrapLoadsOnlyTheEnabledProvisionedOperator(t *testing.T) {
	for _, tc := range []struct {
		name    string
		account *BootstrapAccount[string]
		readErr error
		want    int
	}{
		{"active", &BootstrapAccount[string]{Account: "operator", Enabled: true, NonLocked: true}, nil, 200},
		{"missing", nil, nil, 401},
		{"disabled", &BootstrapAccount[string]{Account: "inactive", NonLocked: true}, nil, 401},
		{"locked", &BootstrapAccount[string]{Account: "locked", Enabled: true}, nil, 401},
		{"read error", nil, errors.New("unavailable"), 500},
	} {
		t.Run(tc.name, func(t *testing.T) {
			count := 0
			load := func(_ context.Context, subject string) (*BootstrapAccount[string], error) {
				count++
				if subject != provisionedEmail {
					t.Error("wrong bootstrap account")
				}
				return tc.account, tc.readErr
			}
			user, code, err := AuthenticateBootstrap(t.Context(), fixtureBootstrap(), " "+strings.ToUpper(provisionedEmail)+" ", fixturePassword, load)
			if count != 1 || code != tc.want || !errors.Is(err, tc.readErr) || code == 200 && user != "operator" || code != 200 && user != "" {
				t.Fatalf("status %d, loads %d, error %v", code, count, err)
			}
		})
	}
}

func TestBootstrapRejectsIncompleteSettingsBeforeLoadingAnAccount(t *testing.T) {
	for _, tc := range []struct {
		name            string
		configure       func(*config.Runtime)
		email, password string
		want            int
	}{
		{"operator changed", func(c *config.Runtime) { c.OperatorUser = "other@example.org" }, provisionedEmail, fixturePassword, 404},
		{"invalid address", func(c *config.Runtime) { c.BootstrapEmail = "other@example.org"; c.OperatorUser = c.BootstrapEmail }, "other@example.org", fixturePassword, 404},
		{"missing configuration", func(c *config.Runtime) { c.PasswordSHA256 = "" }, provisionedEmail, fixturePassword, 404},
		{"unrelated email", nil, "member@example.org", fixturePassword, 404},
		{"empty", nil, provisionedEmail, " ", 401},
		{"too long", nil, provisionedEmail, strings.Repeat("x", 513), 401},
	} {
		t.Run(tc.name, func(t *testing.T) {
			b := fixtureBootstrap()
			if tc.configure != nil {
				tc.configure(b.Config)
			}
			_, code, err := AuthenticateBootstrap(t.Context(), b, tc.email, tc.password, func(context.Context, string) (*BootstrapAccount[string], error) {
				t.Error("loaded an account without a verified proof")
				return nil, nil
			})
			if code != tc.want || err != nil {
				t.Fatalf("status %d, error %v", code, err)
			}
		})
	}
}

func TestBootstrapFailureWindowMatchesJava(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		b := fixtureBootstrap()
		for range 5 {
			if identity, code := b.Check(provisionedEmail, "invalid fixture"); identity != "" || code != 401 {
				t.Fatalf("unexpected identity or status %d", code)
			}
		}
		time.Sleep(time.Minute - time.Millisecond)
		if _, code := b.Check(provisionedEmail, fixturePassword); code != 429 {
			t.Fatalf("before window expiry: %d", code)
		}
		time.Sleep(time.Millisecond)
		if id, code := b.Check(provisionedEmail, fixturePassword); code != 200 || id != provisionedEmail {
			t.Fatalf("at window expiry: %d", code)
		}
	})
}
func TestBootstrapReanchorsAWindowWithAFutureStart(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		b := fixtureBootstrap()
		if _, code := b.Check(provisionedEmail, "invalid fixture"); code != 401 {
			t.Fatal(code)
		}
		b.started = time.Now().Add(time.Minute)
		if _, code := b.Check(provisionedEmail, "invalid fixture"); code != 401 {
			t.Fatal(code)
		}
		if !b.started.Equal(time.Now()) || b.failed != 1 {
			t.Errorf("failure window: start %v, failures %d", b.started, b.failed)
		}
	})
}
