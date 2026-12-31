// Package transport is linked only by distributed assemblies.
package transport

import (
	"bufio"
	"bytes"
	"context"
	"crypto/subtle"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"mime"
	"net"
	"net/http"
	"net/url"
	"regexp"
	"strings"
	"time"

	"github.com/fssrepository/myscoutee-base/server/go/common/util"
)

const ModeHeader = "X-MyScoutee-Session-Mode"

type Mode string

const (
	Real Mode = "REAL"
	Demo Mode = "DEMO"
)

func (m Mode) Valid() bool { return m == Real || m == Demo }

var tokenPattern = regexp.MustCompile(`^[A-Za-z0-9_-]{43,128}$`)
var servicePattern = regexp.MustCompile(`^[a-z][a-z0-9-]{0,63}$`)
var ErrInvalid = errors.New("invalid internal request or response")

type RemoteError struct {
	Code       string
	Status     int
	RemoteCode string
}

func (e *RemoteError) Error() string {
	return fmt.Sprintf("internal read failed: %s (%d)", e.Code, e.Status)
}

type Client struct {
	origin, token string
	http          *http.Client
	slots         chan struct{}
	Observe       func(operation, outcome string, elapsed time.Duration)
}

func NewClient(origin, token string, allowHTTP bool, connect, request time.Duration) (*Client, error) {
	return NewClientWithLimit(origin, token, allowHTTP, connect, request, 30*time.Second)
}

func NewClientWithLimit(origin, token string, allowHTTP bool, connect, request, limit time.Duration) (*Client, error) {
	u, err := url.Parse(origin)
	if err != nil || u.Hostname() == "" || u.User != nil || strings.ContainsAny(origin, "?#") || u.Path != "" && u.Path != "/" || u.Scheme != "https" && !(allowHTTP && u.Scheme == "http") || !tokenPattern.MatchString(token) || connect <= 0 || connect > 10*time.Second || request <= 0 || request > limit || limit > 15*time.Minute {
		return nil, ErrInvalid
	}
	transport := &http.Transport{DialContext: (&net.Dialer{Timeout: connect}).DialContext, DisableCompression: true, IdleConnTimeout: 90 * time.Second}
	return &Client{origin: strings.TrimSuffix(origin, "/"), token: token, slots: make(chan struct{}, 8), http: &http.Client{Transport: transport, Timeout: request, CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse }}}, nil
}

// WithTransport keeps the configured origin, credentials, timeouts and concurrency
// budget while letting a caller supply its HTTP transport.
func (c *Client) WithTransport(rt http.RoundTripper) *Client {
	clone := *c
	h := *c.http
	h.Transport = rt
	clone.http = &h
	return &clone
}

func (c *Client) Close() { c.http.CloseIdleConnections() }

type Call struct {
	Operation, Path string
	Mode            Mode
	Body            []byte
	Headers         http.Header
	MaxResponse     int64
}

func (c *Client) do(ctx context.Context, call Call, accept string, public bool, consume func(*http.Response) error) (err error) {
	start := time.Now()
	outcome := "failure"
	defer func() {
		if c.Observe != nil {
			c.Observe(call.Operation, outcome, time.Since(start))
		}
	}()
	if !strings.HasPrefix(call.Path, "/") || strings.HasPrefix(call.Path, "//") || call.MaxResponse < 1 || !public && !call.Mode.Valid() {
		return ErrInvalid
	}
	select {
	case c.slots <- struct{}{}:
		defer func() { <-c.slots }()
	default:
		outcome = "busy"
		return &RemoteError{Code: "BUSY"}
	}
	method := "GET"
	if call.Body != nil || public {
		method = "POST"
	}
	r, err := http.NewRequestWithContext(ctx, method, c.origin+call.Path, bytes.NewReader(call.Body))
	if err != nil {
		return ErrInvalid
	}
	r.Header.Set("Accept", accept)
	for name, values := range call.Headers {
		for _, v := range values {
			r.Header.Add(name, v)
		}
	}
	if !public {
		r.Header.Set("Authorization", "Bearer "+c.token)
		r.Header.Set(ModeHeader, string(call.Mode))
		if call.Body != nil {
			r.Header.Set("Content-Type", "application/json")
		}
	}
	response, err := c.http.Do(r)
	if err == nil {
		defer response.Body.Close()
		err = consume(response)
	}
	switch {
	case err == nil:
		outcome = "success"
	case errors.Is(err, context.DeadlineExceeded):
		outcome = "timeout"
		return &RemoteError{Code: "TIMEOUT"}
	case errors.Is(err, context.Canceled):
		outcome = "interrupted"
		return &RemoteError{Code: "INTERRUPTED"}
	case response == nil:
		outcome = "unavailable"
		return &RemoteError{Code: "UNAVAILABLE"}
	default:
		outcome = "rejected"
	}
	return err
}

func mediaType(r *http.Response) string {
	v, _, _ := mime.ParseMediaType(r.Header.Get("Content-Type"))
	return v
}

func decodeResponse(r *http.Response, max int64, value any) error {
	body, err := io.ReadAll(io.LimitReader(r.Body, max+1))
	if err != nil {
		return err
	}
	if int64(len(body)) > max {
		return ErrInvalid
	}
	isJSON := mediaType(r) == "application/json"
	if r.StatusCode != 200 {
		remote := &RemoteError{Code: "HTTP_ERROR", Status: r.StatusCode}
		var obj map[string]any
		if isJSON && json.Unmarshal(body, &obj) == nil && len(obj) == 1 {
			remote.RemoteCode, _ = obj["code"].(string)
		}
		return remote
	}
	if !isJSON || bytes.Equal(bytes.TrimSpace(body), []byte("null")) || json.Unmarshal(body, value) != nil {
		return &RemoteError{Code: "INVALID_RESPONSE", Status: 200}
	}
	return nil
}

func (c *Client) Exchange(ctx context.Context, call Call, result any) error {
	return c.do(ctx, call, "application/json", false, func(r *http.Response) error { return decodeResponse(r, call.MaxResponse, result) })
}

func (c *Client) Lines(ctx context.Context, call Call, maxFrame int, consume func([]byte) error) error {
	if maxFrame < 1 || int64(maxFrame) > call.MaxResponse {
		return ErrInvalid
	}
	return c.do(ctx, call, "application/x-ndjson", false, func(r *http.Response) error {
		if r.StatusCode != 200 || mediaType(r) != "application/x-ndjson" {
			return ErrInvalid
		}
		reader := bufio.NewReaderSize(io.LimitReader(r.Body, call.MaxResponse+1), maxFrame+1)
		remaining := call.MaxResponse
		for {
			line, err := reader.ReadSlice('\n')
			if err == io.EOF && len(line) == 0 {
				return nil
			}
			remaining -= int64(len(line))
			if err != nil || len(line) < 2 || len(line) > maxFrame+1 || remaining < 0 {
				return ErrInvalid
			}
			if err = consume(bytes.Clone(line[:len(line)-1])); err != nil {
				return err
			}
		}
	})
}

type Principal struct {
	Caller, Authority string
	Mode              Mode
}

type principalKey struct{}

func Verified(ctx context.Context) (Principal, bool) {
	v, ok := ctx.Value(principalKey{}).(Principal)
	return v, ok
}

func Internal(callers map[string]string, authority string, next http.Handler) (http.Handler, error) {
	if callers == nil || len(callers) > 64 {
		return nil, ErrInvalid
	}
	expected := map[string]string{}
	for name, t := range callers {
		if !tokenPattern.MatchString(t) || !servicePattern.MatchString(name) || expected["Bearer "+t] != "" {
			return nil, ErrInvalid
		}
		expected["Bearer "+t] = name
	}
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Cache-Control", "no-store")
		w.Header().Set("Content-Type", "application/json")
		auth := r.Header.Values("Authorization")
		caller := ""
		if len(auth) == 1 && len(auth[0]) <= 135 {
			for value, name := range expected {
				if subtle.ConstantTimeCompare([]byte(value), []byte(auth[0])) == 1 {
					caller = name
				}
			}
		}
		if caller == "" {
			w.Header().Set("WWW-Authenticate", `Bearer realm="internal-read"`)
			fail(w, 401, "UNAUTHORIZED")
			return
		}
		modes := r.Header.Values(ModeHeader)
		if len(modes) != 1 || !Mode(modes[0]).Valid() {
			fail(w, 400, "INVALID_SESSION_MODE")
			return
		}
		ctx := context.WithValue(r.Context(), principalKey{}, Principal{caller, authority, Mode(modes[0])})
		next.ServeHTTP(w, r.WithContext(ctx))
	}), nil
}

func fail(w http.ResponseWriter, status int, code string) {
	w.WriteHeader(status)
	json.NewEncoder(w).Encode(map[string]string{"code": code})
}

func QueryPath(path string, pairs map[string]*string) (string, error) {
	values := url.Values{}
	for k, v := range pairs {
		if v != nil {
			if util.Length(*v) > 512 {
				return "", ErrInvalid
			}
			values.Set(k, *v)
		}
	}
	if len(values) > 0 {
		path += "?" + values.Encode()
	}
	return path, nil
}

type Remote struct {
	Client *Client
	Mode   Mode
}

func (r Remote) Read(ctx context.Context, path, operation string, maxResponse int64, out any) error {
	return r.Client.Exchange(ctx, Call{Path: path, Operation: operation, Mode: r.Mode, MaxResponse: maxResponse}, out)
}

func (r Remote) Post(ctx context.Context, path, operation string, maxRequest, maxResponse int64, v, out any) error {
	raw, err := json.Marshal(v)
	if err != nil || int64(len(raw)) > maxRequest {
		return ErrInvalid
	}
	return r.Client.Exchange(ctx, Call{Path: path, Operation: operation, Mode: r.Mode, Body: raw, MaxResponse: maxResponse}, out)
}

func (c *Client) Authorize(ctx context.Context, target string, headers http.Header, out any) error {
	headers.Set("X-MyScoutee-Authorization-Token", c.token)
	call := Call{Path: target, Operation: "public-authority.authorize", Headers: headers, MaxResponse: 32768}
	return c.do(ctx, call, "application/json", true, func(r *http.Response) error { return decodeResponse(r, 32768, out) })
}

func Endpoint(owner func(*http.Request) (any, error), unavailable string) http.HandlerFunc {
	return func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		w.Header().Set("Cache-Control", "no-store")
		if principal, ok := Verified(r.Context()); !ok || !principal.Mode.Valid() {
			fail(w, 401, "UNAUTHORIZED")
			return
		}
		result, err := owner(r)
		if errors.Is(err, ErrInvalid) {
			fail(w, 400, "INVALID_REQUEST")
			return
		}
		if err != nil || result == nil {
			fail(w, 503, unavailable)
			return
		}
		json.NewEncoder(w).Encode(result)
	}
}
