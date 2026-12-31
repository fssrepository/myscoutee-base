package transport

import (
	"errors"
	"fmt"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	support "github.com/fssrepository/myscoutee-base/server/go/common/transport"
	"github.com/fssrepository/myscoutee-base/server/go/internal/testhttp"
)

func TestAuthorizePreservesPublicRequestAndRestrictsHeaders(t *testing.T) {
	token := strings.Repeat("x", 43)
	rt := testhttp.Handler(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Method != "POST" || r.URL.RequestURI() != "/item?a=b%20c" {
			t.Errorf("request %s %s", r.Method, r.URL)
		}
		for key, want := range map[string]string{TokenHeader: token, ClientHeader: "test-service", NonceHeader: "nonce", MethodHeader: "DELETE", PeerHeader: "::1", "Authorization": "Bearer user", "Cookie": "session=public", "X-Private": "", "X-App-Session-Kind": "demo"} {
			if r.Header.Get(key) != want {
				t.Errorf("wrong header %s", key)
			}
		}
		w.Header().Set("Content-Type", "application/json")
		fmt.Fprint(w, `{"mode":"DEMO","actor":"member"}`)
	}))

	c, err := support.NewClient("https://authority.test", token, true, time.Second, 5*time.Second)
	if err != nil {
		t.Fatal(err)
	}
	c = c.WithTransport(rt)
	defer c.Close()
	source := httptest.NewRequest("DELETE", "/item?a=b%20c", nil)
	source.RemoteAddr = "[::1]:2345"
	source.Header.Set("Authorization", "Bearer user")
	source.Header.Set("Cookie", "session=public")
	source.Header.Set("X-App-Session-Kind", "demo")
	source.Header.Set("X-Private", "secret")
	source.Header.Set(PeerHeader, "untrusted")
	got, err := Authorize(t.Context(), c, "test-service", "nonce", source)
	if err != nil || got.Actor == nil || *got.Actor != "member" || got.Mode != support.Demo || strings.Contains(got.String(), "member") {
		t.Fatalf("invalid result %v %v", got, err)
	}
	if source.Header.Get(TokenHeader) != "" || source.Header.Get(PeerHeader) != "untrusted" {
		t.Error("original request modified")
	}
}

func TestAuthorizeRejectsInconsistentResults(t *testing.T) {
	for _, tc := range []struct {
		name, reply string
		valid       bool
	}{
		{"unknown mode", `{"mode":"test"}`, false},
		{"both identities", `{"mode":"REAL","actor":"a","mediaUserId":"u"}`, false},
		{"empty media user", `{"mode":"REAL","mediaUserId":" "}`, false},
		{"long media", `{"mode":"REAL","mediaUserId":"` + strings.Repeat("x", 513) + `"}`, false},
		{"long actor", `{"mode":"REAL","actor":"` + strings.Repeat("x", 8193) + `"}`, false},
		{"media", `{"mode":"REAL","mediaUserId":"u"}`, true},
	} {
		t.Run(tc.name, func(t *testing.T) {
			rt := testhttp.Handler(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				if r.Header.Get(PeerHeader) != "peer" {
					t.Error("missing peer")
				}
				w.Header().Set("Content-Type", "application/json")
				fmt.Fprint(w, tc.reply)
			}))

			c, err := support.NewClient("https://authority.test", strings.Repeat("s", 43), true, time.Second, 5*time.Second)
			if err != nil {
				t.Fatal(err)
			}
			c = c.WithTransport(rt)
			defer c.Close()
			r := httptest.NewRequest("GET", "/media/private", nil)
			r.RemoteAddr = "peer"
			got, err := Authorize(t.Context(), c, "media", "nonce", r)
			if tc.valid {
				if err != nil || got.MediaUserID == nil || *got.MediaUserID != "u" {
					t.Fatalf("media identity: %v", err)
				}
			} else if !errors.Is(err, support.ErrInvalid) {
				t.Fatal(err)
			}
		})
	}
}

func TestAuthorizationValidatesBeforeTransport(t *testing.T) {
	for _, tc := range []struct{ service, path, cookie string }{{"INVALID", "/", ""}, {"chat", "//other", ""}, {"chat", "/" + strings.Repeat("a", 4096), ""}, {"chat", "/", strings.Repeat("v", 32768)}} {
		r := httptest.NewRequest("GET", tc.path, nil)
		r.Header.Set("Cookie", tc.cookie)
		if _, err := Authorize(t.Context(), nil, tc.service, "nonce", r); !errors.Is(err, support.ErrInvalid) {
			t.Fatal(err)
		}
	}
}

func TestInvalidAuthorizationTargets(t *testing.T) {
	for _, raw := range []string{"#fragment", "a\\b", "\x7f", "\n"} {
		r := httptest.NewRequest("GET", "/item", nil)
		r.URL.RawQuery = raw
		if _, err := Authorize(t.Context(), nil, "chat", "nonce", r); err != support.ErrInvalid {
			t.Fatal(raw, err)
		}
	}
	r := httptest.NewRequest("GET", "*", nil)
	if _, err := Authorize(t.Context(), nil, "chat", "nonce", r); err != support.ErrInvalid {
		t.Fatal(err)
	}
}
