package service

import (
	"io"
	"net/http"
	"net/http/httptest"
	"testing"

	"github.com/fssrepository/myscoutee-base/server/go/domain/email/api"
)

func TestEmailDeliveryOutcome(t *testing.T) {
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		_, _ = io.Copy(io.Discard, r.Body)
		if r.Header.Get("Authorization") != "Bearer test" {
			t.Error("wrong credential")
		}
		switch r.URL.Path {
		case "/busy":
			w.Header().Set("Retry-After", "90")
			w.WriteHeader(429)
		case "/lost":
			c, _, err := w.(http.Hijacker).Hijack()
			if err != nil {
				t.Error(err)
				return
			}
			c.Close()
		case "/accepted":
			w.Header().Set("X-Message-Id", "delivered")
			w.WriteHeader(202)
		}
	}))
	defer server.Close()
	send := func(path string) api.EmailSendResult {
		t.Setenv("EMAIL_SENDGRID_ENDPOINT", server.URL+path)
		return sendGrid(t.Context(), api.EmailSendRequest{ToEmail: "recipient@example.invalid", TextBody: "test"}, "test")
	}
	if r := send("/busy"); !r.Retryable || r.RetryAfterSeconds != 90 || r.Accepted {
		t.Fatal("missing backoff")
	}
	if r := send("/lost"); !r.OutcomeUnknown || r.Retryable || r.Accepted {
		t.Fatal("ambiguous response must not be retried")
	}
	if r := send("/accepted"); !r.Accepted || r.ProviderMessageID != "delivered" {
		t.Fatal("missing provider id")
	}
}
