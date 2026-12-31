package transport

import (
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"slices"
	"strings"
	"testing"

	support "github.com/fssrepository/myscoutee-base/server/go/common/transport"
	"github.com/fssrepository/myscoutee-base/server/go/domain/platform/api"
	"github.com/fssrepository/myscoutee-base/server/go/domain/platform/dto"
	"github.com/fssrepository/myscoutee-base/server/go/internal/transporttest"
)

func TestPlatformRemoteReadsOwnerAndChecksResults(t *testing.T) {
	mux := http.NewServeMux()
	mux.Handle("GET "+Auth, AuthenticationEndpoint(func(ctx context.Context) (bool, error) {
		p, ok := support.Verified(ctx)
		if !ok {
			t.Error("missing principal")
		}
		return p.Mode == support.Real, nil
	}))
	branding := api.ResolvedDeploymentBranding{ProductName: "Team", LogoURL: "https://service.test/logo", Revision: 27}
	mux.Handle("GET "+Branding, BrandingEndpoint(func(context.Context) (api.ResolvedDeploymentBranding, error) { return branding, nil }))
	mux.Handle("GET "+Recipients, RecipientsEndpoint(func(context.Context) (dto.OperatorNotificationRecipientsDTO, error) {
		return dto.OperatorNotificationRecipientsDTO{Users: []string{"one", "two"}}, nil
	}))
	mux.HandleFunc("GET "+Emails, func(w http.ResponseWriter, _ *http.Request) { json.NewEncoder(w).Encode([]string{"a@example.test"}) })
	mux.HandleFunc("POST "+Classify, func(w http.ResponseWriter, r *http.Request) {
		var in struct{ Emails []string }
		if err := json.NewDecoder(r.Body).Decode(&in); err != nil {
			t.Error(err)
		}
		result := []string{}
		if slices.Contains(in.Emails, "a@example.test") {
			result = append(result, "a@example.test")
		}
		json.NewEncoder(w).Encode(result)
	})
	r := Remote{transporttest.Remote(t, mux)}
	ctx := t.Context()
	for _, mode := range []support.Mode{support.Demo, support.Real} {
		r.Mode = mode
		if enabled, err := r.FirebaseEnabled(ctx); err != nil || enabled != (mode == support.Real) {
			t.Error(mode, enabled, err)
		}
	}
	if got, err := r.Resolve(ctx); err != nil || got != branding {
		t.Fatal(got, err)
	}
	if got, err := r.OperatorRecipients(ctx); err != nil || !slices.Equal(got.Users, []string{"one", "two"}) {
		t.Fatal(got, err)
	}
	if got, err := r.AdminEmails(ctx); err != nil || !slices.Equal(got, []string{"a@example.test"}) {
		t.Fatal(got, err)
	}
	if ok, err := r.IsAdminEmail(ctx, "a@example.test"); err != nil || !ok {
		t.Fatal(ok, err)
	}
	if got, err := r.AdminEmailsAmong(ctx, []string{"a@example.test", "b@example.test"}); err != nil || !got["a@example.test"] || len(got) != 1 {
		t.Fatal(got, err)
	}
	if got, err := r.AdminEmailsAmong(ctx, []string{}); err != nil || got == nil || len(got) != 0 {
		t.Fatal(got, err)
	}
}

func TestPlatformRemoteRejectsIncompleteResponses(t *testing.T) {
	for _, tc := range []struct {
		path, body string
		read       func(Remote) error
	}{
		{Emails, "[null]", func(r Remote) error { _, err := r.AdminEmails(t.Context()); return err }},
		{Classify, "[null]", func(r Remote) error { _, err := r.IsAdminEmail(t.Context(), "a"); return err }},
		{Classify, `["foreign"]`, func(r Remote) error { _, err := r.IsAdminEmail(t.Context(), "a"); return err }},
		{Recipients, "{}", func(r Remote) error { _, err := r.OperatorRecipients(t.Context()); return err }},
		{Branding, "{}", nil},
		{Branding, `{"resolved":true}`, nil},
		{Branding, `{"resolved":true,"value":{}}`, nil},
		{Branding, `{"resolved":true,"value":{"productName":"test"}}`, nil},
	} {
		t.Run(tc.path, func(t *testing.T) {
			r := Remote{transporttest.Remote(t, http.HandlerFunc(func(w http.ResponseWriter, req *http.Request) {
				if req.URL.Path != tc.path {
					t.Error(req.URL.Path)
				}
				w.Write([]byte(tc.body))
			}))}
			read := tc.read
			if read == nil {
				read = func(r Remote) error { _, err := r.Resolve(t.Context()); return err }
			}
			if err := read(r); !errors.Is(err, support.ErrInvalid) {
				t.Fatal(err)
			}
			r.Mode = "unknown"
			if err := read(r); err == nil {
				t.Fatal("transport failure ignored")
			}
		})
	}
	for _, ids := range [][]string{nil, make([]string, 4097), {strings.Repeat("x", 321)}} {
		if _, err := (Remote{}).AdminEmailsAmong(t.Context(), ids); !errors.Is(err, support.ErrInvalid) {
			t.Fatal(err)
		}
	}
}

func TestRemoteEmailSecretsEnforceResponseAndSizeBounds(t *testing.T) {
	valid := &dto.EncryptedSecret{Algorithm: "test", KeyID: "key", Nonce: "nonce", Ciphertext: "opaque"}
	large := &dto.EncryptedSecret{Ciphertext: strings.Repeat("x", 300001)}
	ctx := t.Context()
	for _, tc := range []struct {
		name                 string
		resolved             bool
		envelope             *dto.EncryptedSecret
		value                *string
		encryptOK, decryptOK bool
	}{
		{"resolved", true, valid, new("fixture"), true, true},
		{"unresolved", false, valid, new("fixture"), false, false},
		{"missing", true, nil, nil, false, true},
		{"too large", true, large, new(strings.Repeat("x", 65537)), false, false},
	} {
		t.Run(tc.name, func(t *testing.T) {
			remote := Remote{transporttest.Remote(t, http.HandlerFunc(func(w http.ResponseWriter, req *http.Request) {
				var input struct {
					Purpose   api.EmailPurpose
					Plaintext string
					Envelope  *dto.EncryptedSecret
				}
				if err := json.NewDecoder(req.Body).Decode(&input); err != nil {
					t.Error(err)
				}
				var value any
				switch req.URL.Path {
				case Encrypt:
					if input.Purpose != api.Provider || input.Plaintext != "fixture" {
						t.Error("wrong encryption request")
					}
					value = tc.envelope
				case Decrypt:
					if input.Purpose != api.Unsubscribe || input.Envelope == nil || *input.Envelope != *valid {
						t.Error("wrong decryption request")
					}
					value = tc.value
				default:
					t.Error(req.URL.Path)
				}
				json.NewEncoder(w).Encode(map[string]any{"resolved": tc.resolved, "value": value})
			}))}
			got, err := remote.EncryptEmailSecret(ctx, api.Provider, "fixture")
			if (err == nil) != tc.encryptOK || tc.encryptOK && (got == nil || *got != *valid) {
				t.Fatal(err)
			}
			value, err := remote.DecryptEmailSecret(ctx, api.Unsubscribe, valid)
			if (err == nil) != tc.decryptOK || tc.decryptOK && ((value == nil) != (tc.value == nil) || value != nil && *value != *tc.value) {
				t.Fatal(err)
			}
			remote.Mode = "invalid"
			if _, err := remote.EncryptEmailSecret(ctx, api.Provider, "fixture"); err == nil {
				t.Error("lost transport error")
			}
			if _, err := remote.DecryptEmailSecret(ctx, api.Provider, nil); err == nil {
				t.Error("lost transport error")
			}
		})
	}
	var r Remote
	for _, q := range []struct {
		p api.EmailPurpose
		v string
	}{{"", "value"}, {api.Provider, " "}, {api.Provider, strings.Repeat("x", 65537)}} {
		if _, err := r.EncryptEmailSecret(ctx, q.p, q.v); !errors.Is(err, support.ErrInvalid) {
			t.Error(err)
		}
	}
	if _, err := r.DecryptEmailSecret(ctx, "", valid); !errors.Is(err, support.ErrInvalid) {
		t.Error(err)
	}
	for _, env := range []*dto.EncryptedSecret{large, {Algorithm: strings.Repeat("a", 65)}, {KeyID: strings.Repeat("k", 257)}, {Nonce: strings.Repeat("n", 129)}} {
		if _, err := r.DecryptEmailSecret(ctx, api.Provider, env); !errors.Is(err, support.ErrInvalid) {
			t.Error(err)
		}
	}
}

func TestJobAudienceLimits(t *testing.T) {
	limit := strings.Repeat("😀", 256)
	for _, tc := range []struct {
		job   JobContext
		valid bool
	}{
		{JobContext{}, false}, {JobContext{Active: new(false)}, true}, {JobContext{Active: new(true)}, true},
		{JobContext{Active: new(false), GroupID: new("group")}, false},
		{JobContext{Active: new(true), GroupID: &limit}, true},
		{JobContext{Active: new(true), GroupID: new(limit + "x")}, false},
	} {
		if tc.job.Valid() != tc.valid {
			t.Errorf("unexpected job validity for %+v", tc.job)
		}
	}
	ids := make([]string, 4096)
	ids[4095] = limit
	if ValidIDs(nil) || !ValidIDs([]string{}) || !ValidIDs(ids) || ValidIDs(append(ids, "extra")) || ValidIDs([]string{"ok", limit + "x"}) {
		t.Fatal("unexpected audience size or ID limit")
	}
}
