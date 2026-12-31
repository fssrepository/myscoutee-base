package transport

import (
	"context"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"slices"
	"strings"
	"testing"
	"testing/iotest"
	"time"

	"github.com/fssrepository/myscoutee-base/server/go/common/bootstrap"
	"github.com/fssrepository/myscoutee-base/server/go/internal/testhttp"
	"go.mongodb.org/mongo-driver/v2/mongo"
)

var testToken = strings.Repeat("a", 43)

func testClient(t *testing.T, h http.Handler) *Client {
	t.Helper()
	c, err := NewClient("https://owner.test/", testToken, true, time.Second, 5*time.Second)
	if err != nil {
		t.Fatal(err)
	}
	c.http.Transport = testhttp.Handler(h)
	t.Cleanup(c.Close)
	return c
}

func TestClientConfiguration(t *testing.T) {
	for _, origin := range []string{"", "://", "https:///", "https://user:pass@example.org", "https://example.org/path", "https://example.org/?", "https://example.org#fragment", "http://example.org"} {
		if _, err := NewClient(origin, testToken, false, time.Second, time.Second); !errors.Is(err, ErrInvalid) {
			t.Errorf("accepted origin %q", origin)
		}
	}
	for _, cfg := range []struct {
		token                   string
		connect, request, limit time.Duration
	}{
		{"short", 1, 1, 1}, {testToken, 0, 1, 1}, {testToken, 11 * time.Second, 1, 1}, {testToken, 1, 2, 1}, {testToken, 1, 1, 16 * time.Minute},
	} {
		if _, err := NewClientWithLimit("https://example.org", cfg.token, false, cfg.connect, cfg.request, cfg.limit); !errors.Is(err, ErrInvalid) {
			t.Error("accepted invalid token or timeout")
		}
	}
	for _, callers := range []map[string]string{nil, {"invalid service": testToken}, {"service": "short"}, {"first": testToken, "second": testToken}} {
		if _, err := Internal(callers, "owner", nil); !errors.Is(err, ErrInvalid) {
			t.Error("accepted invalid caller configuration")
		}
	}
}

func TestInternalRequestRequiresOneIdentityAndOneMode(t *testing.T) {
	next := Endpoint(func(*http.Request) (any, error) { t.Error("unexpected dispatch"); return nil, nil }, "OFFLINE")
	h, err := Internal(map[string]string{"reader": testToken}, "owner", next)
	if err != nil {
		t.Fatal(err)
	}
	auth := "Bearer " + testToken
	for _, tc := range []struct {
		name          string
		tokens, modes []string
		want          int
	}{
		{"missing", nil, []string{"REAL"}, 401}, {"duplicate", []string{auth, auth}, []string{"REAL"}, 401},
		{"mode missing", []string{auth}, nil, 400}, {"mixed modes", []string{auth}, []string{"REAL", "DEMO"}, 400},
		{"unknown mode", []string{auth}, []string{"LOCAL"}, 400}, {"unverified context", []string{auth}, []string{"REAL"}, 401},
	} {
		t.Run(tc.name, func(t *testing.T) {
			r := httptest.NewRequest("GET", "/", nil)
			for _, token := range tc.tokens {
				r.Header.Add("Authorization", token)
			}
			for _, mode := range tc.modes {
				r.Header.Add(ModeHeader, mode)
			}
			w := httptest.NewRecorder()
			if tc.name == "unverified context" {
				next.ServeHTTP(w, r)
			} else {
				h.ServeHTTP(w, r)
			}
			if w.Code != tc.want || w.Header().Get("Cache-Control") != "no-store" || strings.Contains(w.Body.String(), testToken) {
				t.Fatalf("response %d %s", w.Code, w.Body.String())
			}
		})
	}
}

func TestPrivacyActionsUseVerifiedDatabaseAndRequireAcknowledgement(t *testing.T) {
	binding := Binding{Name: "demo-owner", Credential: "TOKEN"}
	mux := http.NewServeMux()
	t.Setenv("MYSCOUTEE_REMOTE_DEMO_OWNER_URL", "https://owner.test")
	t.Setenv("MYSCOUTEE_REMOTE_DEMO_OWNER_ALLOW_INSECURE_HTTP", "true")
	t.Setenv("MYSCOUTEE_REMOTE_DEMO_OWNER_TOKEN", testToken)
	db := bootstrap.Databases{Real: new(mongo.Database), Demo: new(mongo.Database)}
	a := PrivacyAction{binding, "/cleanup", "purge"}
	err := a.Register(mux, db, func(ctx context.Context, d *mongo.Database, user string) error {
		p, ok := Verified(ctx)
		if !ok || p.Caller != binding.Name || p.Authority != binding.Name {
			t.Error("missing principal")
		}
		if user == "demo" && (d != db.Demo || p.Mode != Demo) || user == "real" && (d != db.Real || p.Mode != Real) {
			t.Error("crossed session modes")
		}
		if user == "failure" {
			return errors.New("private details")
		}
		if user != "real" && user != "demo" {
			t.Errorf("unexpected user %q", user)
		}
		return nil
	})
	if err != nil {
		t.Fatal(err)
	}
	err = RegisterPurge(mux, db, binding, "/ids", func(_ context.Context, _ *mongo.Database, q PurgeIDs) (any, error) {
		if !q.Valid() {
			return nil, ErrInvalid
		}
		return Receipt{Completed: len(q.IDs) > 0}, nil
	})
	if err != nil {
		t.Fatal(err)
	}
	c, err := binding.Client()
	if err != nil {
		t.Fatal(err)
	}
	defer c.Close()
	c.http.Transport = testhttp.Handler(mux)
	group := "group"
	for _, tc := range []struct {
		demo bool
		user string
	}{{true, "demo"}, {false, "real"}} {
		if err := a.Run(t.Context(), c.For(tc.demo), &group, tc.user); err != nil {
			t.Fatal(err)
		}
	}
	if err := a.Run(t.Context(), c.For(true), nil, " "); !errors.Is(err, ErrInvalid) {
		t.Fatal(err)
	}
	var remote *RemoteError
	if err := a.Run(t.Context(), c.For(true), nil, "failure"); !errors.As(err, &remote) || remote.Status != 503 || remote.RemoteCode != "PURGE_OUTCOME_UNKNOWN" || strings.Contains(err.Error(), "private") {
		t.Fatalf("unexpected owner failure %v", err)
	}
	active := true
	q := PurgeIDs{JobScope{&active, &group}, []string{"id"}}
	r := c.For(false)
	if err = r.Purge(t.Context(), "/ids", q); err != nil {
		t.Fatal(err)
	}
	q.IDs = []string{}
	if err = r.Purge(t.Context(), "/ids", q); !errors.Is(err, ErrInvalid) {
		t.Fatalf("missing receipt: %v", err)
	}
	for _, ids := range [][]string{nil, {""}, {"a", " "}, {strings.Repeat("á", 513)}, make([]string, 4097)} {
		q.IDs = ids
		if err = r.Purge(t.Context(), "/ids", q); !errors.As(err, &remote) || remote.Status != 400 || remote.RemoteCode != "INVALID_REQUEST" {
			t.Fatalf("invalid IDs: %v", err)
		}
	}
	for _, body := range []string{"{}{}", "{", "{}tail"} {
		err := c.Exchange(t.Context(), Call{Path: "/cleanup", Mode: Demo, Body: []byte(body), MaxResponse: 100}, &Receipt{})
		if !errors.As(err, &remote) || remote.Status != 400 {
			t.Fatalf("accepted malformed command %q: %v", body, err)
		}
	}
}

func TestRemoteReadAndFailureClassification(t *testing.T) {
	var observed []string
	c := testClient(t, http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Header.Get(ModeHeader) != "REAL" || r.Method != "GET" || r.Header.Get("Authorization") != "Bearer "+testToken {
			t.Error("invalid credentials or method")
		}
		if r.URL.Path == "/redirect" {
			http.Redirect(w, r, "/ok", 302)
			return
		}
		if r.URL.Path != "/text" {
			w.Header().Set("Content-Type", "application/json; charset=utf-8")
		}
		switch r.URL.Path {
		case "/empty":
			fmt.Fprint(w, " null ")
		case "/corrupt":
			fmt.Fprint(w, "{")
		case "/error":
			w.WriteHeader(403)
			fmt.Fprint(w, `{"code":"internal","user":"private"}`)
		default:
			fmt.Fprint(w, `{"id":42}`)
		}
	}))
	c.Observe = func(op, outcome string, _ time.Duration) { observed = append(observed, op+" "+outcome) }
	var out struct{ ID int }
	read := func(ctx context.Context, path string) error { return c.For(false).Read(ctx, path, "read", 64, &out) }
	if err := read(t.Context(), "/ok"); err != nil || out.ID != 42 {
		t.Fatalf("read: %v %v", out, err)
	}
	var remote *RemoteError
	for _, tc := range []struct {
		path, code string
		status     int
	}{{"/empty", "INVALID_RESPONSE", 200}, {"/corrupt", "INVALID_RESPONSE", 200}, {"/text", "INVALID_RESPONSE", 200}, {"/error", "HTTP_ERROR", 403}, {"/redirect", "HTTP_ERROR", 302}} {
		if err := read(t.Context(), tc.path); !errors.As(err, &remote) || remote.Code != tc.code || remote.Status != tc.status || remote.RemoteCode != "" {
			t.Errorf("%s: %v", tc.path, err)
		}
	}
	canceled, cancel := context.WithCancel(t.Context())
	cancel()
	if err := read(canceled, "/ok"); !errors.As(err, &remote) || remote.Code != "INTERRUPTED" {
		t.Fatal(err)
	}
	expired, stop := context.WithDeadline(t.Context(), time.Unix(1, 0))
	defer stop()
	if err := read(expired, "/ok"); !errors.As(err, &remote) || remote.Code != "TIMEOUT" {
		t.Fatal(err)
	}
	for i := 0; i < cap(c.slots); i++ {
		c.slots <- struct{}{}
	}
	if err := read(t.Context(), "/ok"); !errors.As(err, &remote) || remote.Code != "BUSY" {
		t.Fatal(err)
	}
	if !slices.Equal(observed, []string{"read success", "read rejected", "read rejected", "read rejected", "read rejected", "read rejected", "read interrupted", "read timeout", "read busy"}) {
		t.Fatal(observed)
	}
}

func TestBoundedFrames(t *testing.T) {
	stop := errors.New("reader stopped")
	for _, tc := range []struct {
		name, body string
		frame      int
		total      int64
		want       []string
		failure    error
	}{
		{"two frames", "ab\ncd\n", 2, 6, []string{"ab", "cd"}, nil},
		{"missing newline", "ab", 2, 3, nil, ErrInvalid}, {"blank", "\n", 1, 1, nil, ErrInvalid},
		{"large frame", "abc\n", 2, 4, nil, ErrInvalid}, {"large stream", "ab\ncd\n", 2, 5, []string{"ab"}, ErrInvalid},
		{"invalid limit", "a\n", 3, 2, nil, ErrInvalid}, {"consumer error", "a\nb\n", 1, 4, []string{"a"}, stop},
	} {
		t.Run(tc.name, func(t *testing.T) {
			c := testClient(t, http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				if r.Header.Get("Accept") != "application/x-ndjson" {
					t.Error("missing requested format")
				}
				w.Header().Set("Content-Type", "application/x-ndjson")
				fmt.Fprint(w, tc.body)
			}))
			var got []string
			err := c.Lines(t.Context(), Call{Path: "/stream", Mode: Real, MaxResponse: tc.total}, tc.frame, func(frame []byte) error {
				got = append(got, string(frame))
				if tc.failure == stop {
					return stop
				}
				return nil
			})
			if !errors.Is(err, tc.failure) || !slices.Equal(got, tc.want) {
				t.Fatalf("%q %v", got, err)
			}
		})
	}
}

func TestQueryAndRequestLimits(t *testing.T) {
	value, empty := "a + ő", ""
	if path, err := QueryPath("/q", map[string]*string{"key": &value, "empty": &empty, "skip": nil}); err != nil || path != "/q?empty=&key=a+%2B+%C5%91" {
		t.Fatal(path, err)
	}
	long := strings.Repeat("á", 513)
	if _, err := QueryPath("/q", map[string]*string{"q": &long}); !errors.Is(err, ErrInvalid) {
		t.Fatal(err)
	}
	c := testClient(t, http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) { fmt.Fprint(w, "exceeds limit") }))
	for _, path := range []string{"other", "//example.org", "/%", "/ok"} {
		if err := c.For(false).Read(t.Context(), path, "read", 4, new(any)); !errors.Is(err, ErrInvalid) {
			t.Errorf("%s %v", path, err)
		}
	}
	if err := c.For(false).Post(t.Context(), "/", "write", 1, 50, "data", new(any)); !errors.Is(err, ErrInvalid) {
		t.Fatal(err)
	}
}

func TestClientBoundariesAndReadFailures(t *testing.T) {
	ctx := t.Context()
	if _, err := NewClient("ftp://owner.test", testToken, true, time.Second, time.Second); err != ErrInvalid {
		t.Fatal(err)
	}
	if _, err := NewClient("http://owner.test", testToken, true, time.Second, 0); err != ErrInvalid {
		t.Fatal(err)
	}
	c, err := NewClient("http://owner.test", testToken, true, time.Second, time.Second)
	if err != nil {
		t.Fatal(err)
	}
	defer c.Close()
	if path, err := QueryPath("/path", nil); err != nil || path != "/path" {
		t.Fatal("empty query")
	}
	for _, call := range []Call{{Path: "/", Mode: Real}, {Path: "/", MaxResponse: 1}} {
		if err := c.Exchange(ctx, call, nil); err != ErrInvalid {
			t.Fatal(err)
		}
	}
	if err := c.For(false).Post(ctx, "/", "op", 20, 20, make(chan int), nil); err != ErrInvalid {
		t.Fatal(err)
	}
	if err := decodeResponse(&http.Response{Body: io.NopCloser(iotest.ErrReader(io.ErrUnexpectedEOF))}, 20, nil); err != io.ErrUnexpectedEOF {
		t.Fatal(err)
	}
	call := Call{Path: "/", Mode: Real, MaxResponse: 64}
	if err := c.Lines(ctx, call, 0, nil); err != ErrInvalid {
		t.Fatal(err)
	}
	for _, code := range []int{200, 500} {
		client := c.WithTransport(testhttp.Transport(func(*http.Request) (*http.Response, error) { return testhttp.JSON(code, "{"), nil }))
		if err := client.Lines(ctx, call, 8, nil); err != ErrInvalid {
			t.Fatal(err)
		}
		if err := client.Exchange(ctx, call, new(any)); err == nil {
			t.Fatal("invalid JSON accepted")
		}
	}
	c = c.WithTransport(testhttp.Transport(func(r *http.Request) (*http.Response, error) {
		if r.Method != "POST" || r.Header.Get("Authorization") != "" || r.Header.Get("X-MyScoutee-Authorization-Token") != testToken {
			t.Fatal("public request headers")
		}
		return testhttp.JSON(200, "{}"), nil
	}))
	if err := c.Authorize(ctx, "/auth", http.Header{}, new(any)); err != nil {
		t.Fatal(err)
	}
}

func TestInvalidPrincipalAndPrivacyRequests(t *testing.T) {
	ctx := t.Context()
	callers := map[string]string{}
	for i := range 65 {
		callers[fmt.Sprint(i)] = testToken
	}
	if _, err := Internal(callers, "owner", nil); err != ErrInvalid {
		t.Fatal(err)
	}
	next := Endpoint(func(*http.Request) (any, error) { return nil, nil }, "MISSING")
	h, err := Internal(map[string]string{"user": testToken}, "owner", next)
	if err != nil {
		t.Fatal(err)
	}
	for _, token := range []string{"Bearer " + testToken, strings.Repeat("x", 136), "Bearer " + strings.Repeat("z", 43)} {
		r := httptest.NewRequest("GET", "/", nil)
		r.Header.Set("Authorization", token)
		r.Header.Set(ModeHeader, "REAL")
		w := httptest.NewRecorder()
		h.ServeHTTP(w, r)
		if token == "Bearer "+testToken && w.Code != 503 || token != "Bearer "+testToken && w.Code != 401 {
			t.Fatal(w.Code)
		}
	}
	w := httptest.NewRecorder()
	next.ServeHTTP(w, httptest.NewRequestWithContext(context.WithValue(ctx, principalKey{}, Principal{}), "GET", "/", nil))
	if w.Code != 401 {
		t.Fatal(w.Code)
	}
	binding := Binding{Name: "cleanup", Credential: "TOKEN"}
	action := PrivacyAction{binding, "/cleanup", "purge"}
	t.Setenv("MYSCOUTEE_REMOTE_CLEANUP_TOKEN", "bad")
	mux := http.NewServeMux()
	if action.Register(mux, bootstrap.Databases{}, nil) != ErrInvalid || RegisterPurge[UserCommand](mux, bootstrap.Databases{}, binding, "/ids", nil) != ErrInvalid {
		t.Fatal("invalid binding accepted")
	}
	t.Setenv("MYSCOUTEE_REMOTE_CLEANUP_TOKEN", testToken)
	if err := action.Register(mux, bootstrap.Databases{}, nil); err != nil {
		t.Fatal(err)
	}
	for _, typ := range []string{"application/json", "text/plain"} {
		r := httptest.NewRequest("POST", "/cleanup", strings.NewReader("{}"))
		r.Header.Set("Authorization", "Bearer "+testToken)
		r.Header.Set(ModeHeader, "DEMO")
		r.Header.Set("Content-Type", typ)
		w := httptest.NewRecorder()
		mux.ServeHTTP(w, r)
		if w.Code != 400 {
			t.Fatal(w.Code)
		}
	}
	c := testClient(t, http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		fmt.Fprint(w, `{"completed":false}`)
	}))
	if err := action.Run(ctx, c.For(false), nil, "u"); err != ErrInvalid {
		t.Fatal(err)
	}
}

func TestTransportUnavailable(t *testing.T) {
	c := testClient(t, http.NotFoundHandler()).WithTransport(testhttp.Transport(func(*http.Request) (*http.Response, error) { return nil, io.ErrUnexpectedEOF }))
	var e *RemoteError
	if err := c.For(false).Read(t.Context(), "/", "read", 32, nil); !errors.As(err, &e) || e.Code != "UNAVAILABLE" {
		t.Fatal(err)
	}
}
