package service

import (
	"github.com/fssrepository/myscoutee-base/server/go/internal/testhttp"
	"io"
	"net"
	"net/http"
	"os"
	"testing"

	"github.com/fssrepository/myscoutee-base/server/go/domain/email/api"
)

func TestEmailDeliveryOutcome(t *testing.T) {
	interceptEmail(t, func(r *http.Request) (*http.Response, error) {
		defer r.Body.Close()
		_, _ = io.Copy(io.Discard, r.Body)
		if r.Header.Get("Authorization") != "Bearer test" {
			t.Error("wrong credential")
		}
		switch r.URL.Path {
		case "/busy":
			res := testhttp.JSON(429, "")
			res.Header.Set("Retry-After", "90")
			return res, nil
		case "/lost":
			return nil, io.ErrUnexpectedEOF
		case "/accepted":
			res := testhttp.JSON(202, "")
			res.Header.Set("X-Message-Id", "delivered")
			return res, nil
		default:
			t.Fatal(r.URL)
			return nil, nil
		}
	})
	send := func(path string) api.EmailSendResult {
		t.Setenv("EMAIL_SENDGRID_ENDPOINT", "http://mail.test"+path)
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

func TestSendGridDefaultEndpointAndNonDialErrors(t *testing.T) {
	if sendGridHTTP.CheckRedirect(nil, nil) != http.ErrUseLastResponse {
		t.Fatal("redirects allowed")
	}
	t.Setenv("EMAIL_SENDGRID_ENDPOINT", "")
	if err := os.Unsetenv("EMAIL_SENDGRID_ENDPOINT"); err != nil {
		t.Fatal(err)
	}
	if got := postSendGrid(t.Context(), "", "", map[string]any{"invalid": make(chan int)}); got.ErrorMessage != "Invalid email payload." {
		t.Fatal(got)
	}
	for _, failed := range []bool{false, true} {
		interceptEmail(t, func(r *http.Request) (*http.Response, error) {
			defer r.Body.Close()
			if r.URL.String() != "https://api.sendgrid.com/v3/mail/send" {
				t.Fatal(r.URL)
			}
			if failed {
				return nil, &net.OpError{Op: "write", Err: io.ErrClosedPipe}
			}
			return testhttp.JSON(199, "unexpected"), nil
		})
		got := sendGrid(t.Context(), api.EmailSendRequest{ToEmail: "a@example.org"}, "key")
		if got.OutcomeUnknown != failed || got.Accepted || got.Retryable {
			t.Fatal(got)
		}
	}
}
