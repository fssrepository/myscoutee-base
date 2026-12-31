package controller

import (
	"context"
	"fmt"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/fssrepository/myscoutee-base/server/go/common/bootstrap"
	account "github.com/fssrepository/myscoutee-base/server/go/domain/accounts/service"
	"github.com/fssrepository/myscoutee-base/server/go/domain/email/service"
	i18n "github.com/fssrepository/myscoutee-base/server/go/domain/localization/service"
	platform "github.com/fssrepository/myscoutee-base/server/go/domain/platform/service"
	"github.com/fssrepository/myscoutee-base/server/go/internal/accounttest"
	mt "github.com/fssrepository/myscoutee-base/server/go/internal/mongotest"
	"go.mongodb.org/mongo-driver/v2/bson"
	"go.mongodb.org/mongo-driver/v2/mongo"
)

func emailRoutes(t *testing.T, replies ...bson.D) (*http.ServeMux, *mt.Fixture) {
	t.Helper()
	auth, f := accounttest.New(t, replies...)
	labels, err := i18n.Consumer(func(_ context.Context, _, lang, _ string) (i18n.Bundle, error) {
		return i18n.Bundle{Lang: lang, Version: "v1", Data: map[string]string{"email.unsubscribe.title": "<Title>", "email.unsubscribe.action": "Confirm"}}, nil
	}).Resolve(t.Context(), "hu")
	if err != nil {
		t.Fatal(err)
	}
	mux := http.NewServeMux()
	Register(mux, auth, bootstrap.Databases{Demo: f.DB, Real: f.DB}, map[*mongo.Database]*i18n.Cache{f.DB: labels})
	return mux, f
}

func TestOperatorEmailRoutes(t *testing.T) {
	const path = "/operator/email-configuration"
	empty := mt.Rows("operatorEmailConfigurations")
	for _, tc := range []struct {
		name, method, body string
		status             int
		replies            []bson.D
	}{
		{"member", "GET", "", 403, nil},
		{"snapshot", "GET", "", 200, []bson.D{empty}},
		{"invalid", "PUT", "{", 400, nil},
		{"trailing body", "PUT", "{} {}", 400, nil},
		{"oversized padding", "PUT", "{}" + strings.Repeat(" ", 65536), 400, nil},
		{"too large", "PUT", strings.Repeat(" ", 65536) + "{}", 400, nil},
		{"invalid provider", "PUT", `{"enabled":true}`, 400, []bson.D{empty}},
		{"stale", "PUT", `{"expectedRevision":1}`, 409, []bson.D{empty}},
		{"unavailable", "GET", "", 500, []bson.D{mt.Failure()}},
		{"saved", "PUT", "{}", 200, []bson.D{empty, mt.Written(1), mt.Rows("operatorEmailConfigurations", bson.M{"revision": 1})}},
	} {
		t.Run(tc.name, func(t *testing.T) {
			mux, f := emailRoutes(t, tc.replies...)
			r := accounttest.Member(tc.method, path, tc.body)
			if tc.name != "member" {
				r = account.WithDelegatedActor(r, &account.Principal{Operator: true, User: bson.M{"operator": true}})
			}
			w := httptest.NewRecorder()
			mux.ServeHTTP(w, r)
			if w.Code != tc.status || len(f.Commands) != 1+len(tc.replies) {
				t.Fatalf("status %d, commands %d", w.Code, len(f.Commands))
			}
			if tc.status == 200 && (!strings.Contains(w.Body.String(), `"credentialConfigured":false`) || strings.Contains(w.Body.String(), `"credential":`)) {
				t.Fatal("unexpected response", w.Body)
			}
		})
	}
}

func TestPublicUnsubscribePageAndConfirmation(t *testing.T) {
	t.Setenv("EMAIL_BASE_URL", "https://example.test")
	path := filepath.Join(t.TempDir(), "key")
	if err := os.WriteFile(path, []byte(strings.Repeat("12", 32)), 0600); err != nil {
		t.Fatal(err)
	}
	t.Setenv("OPERATOR_CONFIGURATION_MASTER_KEY_PATH", path)
	s := service.Subscriptions{Secrets: platform.DeploymentSecrets{}}
	link, err := s.Link(t.Context(), strings.Repeat("a", 64), true)
	if err != nil {
		t.Fatal(err)
	}
	_, token, _ := strings.Cut(link, "#token=")
	body := fmt.Sprintf(`{"token":"%s"}`, token)
	brand := func(logo string) bson.D {
		return mt.Rows("deploymentConfigurations", bson.M{"branding": bson.M{"productName": "Demo & Co", "logoUrl": logo}})
	}
	for _, prefix := range []string{"/public/email/unsubscribe", "/api/public/email/unsubscribe"} {
		for _, tc := range []struct {
			method, suffix, request string
			status                  int
			replies                 []bson.D
			want                    string
		}{
			{"GET", "?lang=hu", "", 200, []bson.D{brand("/logo.png")}, "&lt;Title&gt;"},
			{"GET", "", "", 500, []bson.D{brand("ftp://other.test/logo")}, ""},
			{"GET", "", "", 500, []bson.D{mt.Failure()}, ""},
			{"POST", "", body + " {}", 400, nil, ""},
			{"POST", "/status", body + strings.Repeat(" ", 16384), 400, nil, ""},
			{"POST", "", "{", 400, nil, ""}, {"POST", "/status", "{}", 400, nil, ""},
			{"POST", "/status", body, 200, []bson.D{mt.Rows("emailUnsubscriptions")}, `"unsubscribed":false`},
			{"POST", "", body, 200, []bson.D{mt.Written(1)}, `"unsubscribed":true`},
			{"POST", "", body, 500, []bson.D{mt.Failure()}, ""},
		} {
			mux, f := emailRoutes(t, tc.replies...)
			w := httptest.NewRecorder()
			mux.ServeHTTP(w, httptest.NewRequest(tc.method, prefix+tc.suffix, strings.NewReader(tc.request)))
			if w.Code != tc.status || w.Header().Get("Cache-Control") != "no-store" || !strings.Contains(w.Body.String(), tc.want) || len(f.Commands) != len(tc.replies)+1 {
				t.Fatalf("%s %s returned %d (%d queries)", tc.method, prefix+tc.suffix, w.Code, len(f.Commands))
			}
			if tc.method == "GET" && tc.status == 200 {
				html := w.Body.String()
				if !strings.Contains(html, `lang="hu"`) || !strings.Contains(html, "Demo &amp; Co") || !strings.Contains(html, "https://example.test/logo.png") || w.Header().Get("Referrer-Policy") != "no-referrer" || !strings.Contains(w.Header().Get("Content-Security-Policy"), "script-src 'nonce-") {
					t.Fatal("page context missing")
				}
			}
		}
	}
}
