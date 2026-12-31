// Package testhttp provides in-memory HTTP responses for service tests.
package testhttp

import (
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
)

type Transport func(*http.Request) (*http.Response, error)

func (f Transport) RoundTrip(req *http.Request) (*http.Response, error) { return f(req) }

func JSON(status int, body string) *http.Response {
	return &http.Response{StatusCode: status, Header: http.Header{"Content-Type": {"application/json"}}, Body: io.NopCloser(strings.NewReader(body))}
}

// Handler dispatches a request without binding a port.
func Handler(h http.Handler) Transport {
	return func(r *http.Request) (*http.Response, error) {
		if r.Body != nil {
			defer r.Body.Close()
		}
		if err := r.Context().Err(); err != nil {
			return nil, err
		}
		w := httptest.NewRecorder()
		h.ServeHTTP(w, r)
		return w.Result(), nil
	}
}
