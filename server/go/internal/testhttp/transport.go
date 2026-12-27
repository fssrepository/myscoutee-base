// Package testhttp provides in-memory HTTP responses for service tests.
package testhttp

import (
	"io"
	"net/http"
	"strings"
)

type Transport func(*http.Request) (*http.Response, error)

func (f Transport) RoundTrip(req *http.Request) (*http.Response, error) { return f(req) }

func JSON(status int, body string) *http.Response {
	return &http.Response{StatusCode: status, Header: http.Header{"Content-Type": {"application/json"}}, Body: io.NopCloser(strings.NewReader(body))}
}
