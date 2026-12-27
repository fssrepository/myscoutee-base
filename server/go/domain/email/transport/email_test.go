package transport

import (
	"encoding/json"
	"errors"
	"net/http"
	"net/http/httptest"
	"strconv"
	"strings"
	"testing"
	"time"

	support "github.com/fssrepository/myscoutee-base/server/go/common/transport"
	"github.com/fssrepository/myscoutee-base/server/go/domain/email/service"
)

func TestRemoteEmailLinksAndRendering(t *testing.T) {
	const base = "https://mail.example.test"
	t.Setenv("EMAIL_BASE_URL", base)
	token := strings.Repeat("x", 43)
	owner, err := support.Internal(map[string]string{"reader": token}, "email", LinksEndpoint(service.Subscriptions{}))
	if err != nil {
		t.Fatal(err)
	}
	mux := http.NewServeMux()
	mux.HandleFunc("GET "+BaseURLPath, func(w http.ResponseWriter, r *http.Request) {
		if r.Header.Get(support.ModeHeader) == "REAL" {
			w.Header().Set("Content-Type", "application/json")
			_, _ = w.Write([]byte(`{"resolved":false}`))
			return
		}
		owner.ServeHTTP(w, r)
	})
	mux.HandleFunc("POST "+RenderPath, func(w http.ResponseWriter, r *http.Request) {
		var q struct {
			Template  string
			Variables map[string]string
		}
		if err := json.NewDecoder(r.Body).Decode(&q); err != nil {
			t.Error(err)
		}
		w.Header().Set("Content-Type", "application/json")
		switch q.Template {
		case "missing":
			_, _ = w.Write([]byte(`{"resolved":true}`))
		case "unresolved":
			_, _ = w.Write([]byte(`{"resolved":false,"text":"invalid"}`))
		default:
			_ = json.NewEncoder(w).Encode(map[string]any{"resolved": true, "text": service.RenderText(q.Template, q.Variables)})
		}
	})
	srv := httptest.NewServer(mux)
	defer srv.Close()
	client, err := support.NewClient(srv.URL, token, true, time.Second, 5*time.Second)
	if err != nil {
		t.Fatal(err)
	}
	defer client.Close()
	r := Remote{support.Remote{Client: client, Mode: support.Demo}}
	if got, err := r.BaseURL(t.Context()); err != nil || got != base {
		t.Fatal(got, err)
	}
	if got, err := r.RenderText(t.Context(), "Hi @name", map[string]string{"name": "Sam"}); err != nil || got != "Hi Sam" {
		t.Fatal(got, err)
	}
	r.Mode = support.Real
	if _, err := r.BaseURL(t.Context()); !errors.Is(err, support.ErrInvalid) {
		t.Fatal(err)
	}
	many := map[string]string{}
	for i := 0; i <= 256; i++ {
		many[strconv.Itoa(i)] = "v"
	}
	for _, tc := range []struct {
		text   string
		values map[string]string
	}{
		{"missing", nil}, {"unresolved", nil}, {strings.Repeat("x", 131073), nil}, {"test", many}, {"test", map[string]string{strings.Repeat("k", 513): "x"}}, {"test", map[string]string{"x": strings.Repeat("v", 8193)}},
	} {
		if _, err := r.RenderText(t.Context(), tc.text, tc.values); !errors.Is(err, support.ErrInvalid) {
			t.Fatal("invalid render", err)
		}
	}
	r.Mode = "unknown"
	if _, err := r.BaseURL(t.Context()); err == nil {
		t.Fatal("missing transport failure")
	}
	if _, err := r.RenderText(t.Context(), "text", nil); err == nil {
		t.Fatal("missing render failure")
	}
}
