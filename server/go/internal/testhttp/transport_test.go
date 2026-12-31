package testhttp

import (
	"context"
	"net/http"
	"testing"
)

func TestHandlerWithoutBodyOrAfterCancellation(t *testing.T) {
	calls := 0
	h := Handler(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) { calls++; w.WriteHeader(204) }))
	ctx, cancel := context.WithCancel(t.Context())
	defer cancel()
	req, err := http.NewRequestWithContext(ctx, "GET", "https://owner.test", nil)
	if err != nil {
		t.Fatal(err)
	}
	res, err := h.RoundTrip(req)
	if err != nil || res.StatusCode != 204 {
		t.Fatal(res, err)
	}
	res.Body.Close()
	cancel()
	if _, err := h.RoundTrip(req); err != context.Canceled || calls != 1 {
		t.Fatal(calls, err)
	}
}
