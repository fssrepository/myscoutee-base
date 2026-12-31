package service

import (
	"context"
	"encoding/base64"
	"encoding/json"
	"errors"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/fssrepository/myscoutee-base/server/go/common/bootstrap"
	"github.com/fssrepository/myscoutee-base/server/go/domain/platform/api"
	"github.com/fssrepository/myscoutee-base/server/go/domain/platform/dto"
	platform "github.com/fssrepository/myscoutee-base/server/go/domain/platform/service"
	mt "github.com/fssrepository/myscoutee-base/server/go/internal/mongotest"
	"go.mongodb.org/mongo-driver/v2/bson"
)

func testSubscriptions(t *testing.T) Subscriptions {
	t.Helper()
	// Same disposable key as EmailUnsubscribeServiceTest.setup in Base Java.
	key := filepath.Join(t.TempDir(), "key")
	if err := os.WriteFile(key, []byte("000102030405060708090a0b0c0d0e0f101112131415161718191a1b1c1d1e1f"), 0600); err != nil {
		t.Fatal(err)
	}
	t.Setenv("OPERATOR_CONFIGURATION_MASTER_KEY_PATH", key)
	t.Setenv("EMAIL_BASE_URL", " https://example.test/ ")
	return Subscriptions{Secrets: platform.DeploymentSecrets{}}
}

func duplicateKey() bson.D {
	return bson.D{{Key: "ok", Value: 0}, {Key: "code", Value: 11000}, {Key: "errmsg", Value: "duplicate key"}}
}

func TestUnsubscribeCompatibilityWithJava(t *testing.T) {
	ctx := t.Context()
	s := testSubscriptions(t)
	hash, err := recipientHash(" QA@EXAMPLE.TEST ")
	canonical, _ := recipientHash("qa@example.test")
	if err != nil || hash != canonical || hash == "" {
		t.Fatalf("recipient normalization: %v", err)
	}
	// Produced by EmailUnsubscribeService.link(" QA@EXAMPLE.TEST ") in
	// tokenCarriesItsOwnModeAndNormalizesRecipientWithoutAccountLookup, DEMO.
	data, err := os.ReadFile("testdata/java-demo-unsubscribe.txt")
	if err != nil {
		t.Fatal(err)
	}
	for _, tc := range []struct {
		name    string
		demo    bool
		fixture string
	}{
		{"Java demo", true, strings.TrimSpace(string(data))}, {"Go demo", true, ""}, {"Go real", false, ""},
	} {
		t.Run(tc.name, func(t *testing.T) {
			token := tc.fixture
			if token == "" {
				link, err := s.Link(ctx, hash, tc.demo)
				prefix, fragment, ok := strings.Cut(link, "#token=")
				if err != nil || !ok || prefix != "https://example.test/api/public/email/unsubscribe" || strings.Contains(link, "QA@") || strings.Contains(link, hash) {
					t.Fatalf("unsubscribe link: %v", err)
				}
				token = fragment
			}
			selected := mt.New(t, mt.Rows(unsubscribed), mt.Written(1), mt.Written(0), duplicateKey(), mt.Rows(unsubscribed, bson.M{"_id": hash}), mt.Failure(), mt.Failure())
			other := mt.New(t)
			db := bootstrap.Databases{Demo: other.DB, Real: selected.DB}
			if tc.demo {
				db.Demo, db.Real = db.Real, db.Demo
			}
			for i, confirm := range []bool{false, true, true, true, false, true} {
				got, err := s.Apply(ctx, db, token, confirm)
				if (err != nil) != (i >= 4) || got != (i > 0 && i < 4) {
					t.Fatalf("apply %d confirmed=%v got %v, %v", i, confirm, got, err)
				}
			}
			if len(other.Commands) != 0 || len(selected.Commands) != 7 {
				t.Fatalf("unexpected database access: %d / %d", len(selected.Commands), len(other.Commands))
			}
			for _, i := range []int{0, 4, 5} {
				c := selected.Commands[i]
				if c.Lookup("find").StringValue() != unsubscribed || c.Lookup("filter", "_id").StringValue() != canonical {
					t.Fatal("unexpected recipient lookup", c)
				}
			}
			for _, i := range []int{1, 2, 3, 6} {
				c := selected.Commands[i]
				update := c.Lookup("updates", "0").Document()
				fields, err := update.Lookup("u").Document().Elements()
				if err != nil || len(fields) != 1 || fields[0].Key() != "$setOnInsert" || !update.Lookup("upsert").Boolean() || update.Lookup("q", "_id").StringValue() != canonical || c.Lookup("update").StringValue() != unsubscribed {
					t.Fatal("repeated unsubscribe could replace original date", update)
				}
				if _, err := time.Parse(time.RFC3339Nano, update.Lookup("u", "$setOnInsert", "unsubscribedAtIso").StringValue()); err != nil {
					t.Fatal(err)
				}
			}
		})
	}
}

type missingEmailSecret struct{ api.EmailSecrets }

func (missingEmailSecret) DecryptEmailSecret(context.Context, api.EmailPurpose, *dto.EncryptedSecret) (*string, error) {
	return nil, nil
}

func TestInvalidUnsubscribeCannotWrite(t *testing.T) {
	ctx := t.Context()
	s := testSubscriptions(t)
	f := mt.New(t)
	db := bootstrap.Databases{Demo: f.DB, Real: f.DB}
	check := func(s Subscriptions, token string) {
		t.Helper()
		if got, err := s.Apply(ctx, db, token, true); got || !errors.Is(err, ErrInvalidTicket) || len(f.Commands) > 0 {
			t.Fatal("invalid token reached storage", err)
		}
	}
	for _, raw := range []string{"", strings.Repeat("x", 2049), strings.Repeat("!", 30), strings.Repeat("x", 31), strings.Repeat("x", 31) + "\n"} {
		check(s, raw)
	}
	for _, plain := range []string{"invalid", "{}", `{"recipientHash":"` + strings.Repeat("A", 64) + `","mode":"DEMO"}`, `{"recipientHash":"` + strings.Repeat("g", 64) + `","mode":"REAL"}`, `{"recipientHash":"` + strings.Repeat("a", 64) + `","mode":"test"}`} {
		env, err := s.Secrets.EncryptEmailSecret(ctx, api.Unsubscribe, plain)
		if err != nil {
			t.Fatal(err)
		}
		data, _ := json.Marshal(env)
		v := base64.RawURLEncoding.EncodeToString(data)
		check(s, v)
		check(s, v[:40]+"tampered")
		check(Subscriptions{Secrets: missingEmailSecret{}}, v)
	}
	env, err := s.Secrets.EncryptEmailSecret(ctx, api.Provider, "operator-key")
	if err != nil {
		t.Fatal(err)
	}
	data, _ := json.Marshal(env)
	check(s, base64.RawURLEncoding.EncodeToString(data))
	t.Setenv("OPERATOR_CONFIGURATION_MASTER_KEY_PATH", filepath.Join(t.TempDir(), "missing"))
	if _, err := s.Link(ctx, strings.Repeat("a", 64), true); err == nil {
		t.Fatal("link created without key")
	}
}

func TestPublicEmailURLs(t *testing.T) {
	ctx := t.Context()
	s := testSubscriptions(t)
	if err := os.Unsetenv("EMAIL_BASE_URL"); err != nil {
		t.Fatal(err)
	}
	for _, profile := range []string{"prod", "dev"} {
		t.Setenv("SPRING_PROFILES_ACTIVE", profile)
		url, err := s.PublicURL(ctx)
		if err != nil || !strings.HasSuffix(url, "://localhost") || strings.HasPrefix(url, "https:") != (profile == "prod") {
			t.Fatal(profile, url, err)
		}
	}
	for _, v := range []string{"%", "relative", "https://user@example.test", "https://example.test?test", "https://example.test#", "ftp://example.test"} {
		t.Setenv("EMAIL_BASE_URL", v)
		if _, err := s.Link(ctx, "hash", false); err == nil {
			t.Fatalf("accepted %q", v)
		}
		if _, err := s.LogoURL(ctx, "logo.svg"); err == nil {
			t.Fatalf("logo accepted %q", v)
		}
	}
	t.Setenv("EMAIL_BASE_URL", "http://example.test/path/")
	for _, v := range []string{"ftp://other.test/logo", "%"} {
		if _, err := s.LogoURL(ctx, v); err == nil {
			t.Fatal(v)
		}
	}
	if got, err := s.LogoURL(ctx, "logo.png"); err != nil || got != "http://example.test/path/logo.png" {
		t.Fatal(got, err)
	}
}

func TestUnsubscribeEncodingFailuresNeverProduceALink(t *testing.T) {
	s := testSubscriptions(t)
	failure := errors.New("encoding failed")
	for _, failAt := range []int{1, 2} {
		calls := 0
		link, err := s.ticketLink(t.Context(), ticket{"recipient", "REAL"}, func(v any) ([]byte, error) {
			calls++
			if calls == failAt {
				return nil, failure
			}
			return json.Marshal(v)
		})
		if link != "" || err != failure || calls != failAt {
			t.Fatal(link, err, calls)
		}
	}
	if _, err := resolveLogo("%zz", "logo.png"); err == nil {
		t.Fatal("invalid origin")
	}
}

func TestMalformedEmbeddedHTMLEntities(t *testing.T) {
	defer func() {
		if recover() == nil {
			t.Fatal("invalid entity table accepted")
		}
	}()
	htmlReplacer([]byte("{"))
}
