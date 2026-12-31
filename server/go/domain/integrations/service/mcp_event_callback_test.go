package service

import (
	"context"
	"encoding/base64"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/netip"
	"strings"
	"testing"
	"testing/iotest"
	"time"

	"github.com/fssrepository/myscoutee-base/server/go/domain/integrations/document"
	"github.com/fssrepository/myscoutee-base/server/go/domain/integrations/dto"
	mt "github.com/fssrepository/myscoutee-base/server/go/internal/mongotest"
	"github.com/fssrepository/myscoutee-base/server/go/internal/testhttp"
	"go.mongodb.org/mongo-driver/v2/bson"
	"go.mongodb.org/mongo-driver/v2/mongo"
)

func TestCallbackAddressPolicy(t *testing.T) {
	for _, literal := range []string{"0.0.0.0", "0.1.1.1", "127.0.0.1", "100.64.0.1", "100.127.0.1", "192.0.2.1", "192.88.99.1", "198.18.0.1", "198.19.0.1", "198.51.100.1", "203.0.113.1", "240.0.0.1", "::1", "fc00::1", "::ffff:10.1.1.1", "2001:db8::1", "2001:100::1", "2002::1", "3fff::1", "2001:4860::1%zone"} {
		if PublicAddress(netip.MustParseAddr(literal)) {
			t.Errorf("accepted reserved address %s", literal)
		}
	}
	for _, raw := range []string{"https://app.example.org/events", "https://app.example.org:443/notify", "https://8.8.8.8", "https://[2001:4860:4860::8888]"} {
		if _, err := CallbackURL(raw); err != nil {
			t.Error(raw, err)
		}
	}
	for _, raw := range []string{"%", "https://app.example.org/" + strings.Repeat("x", 2048), "https://app.example.org/#", "https://app.example.org:8443", "https://name@app.example.org", "https:///path", "http://app.example.org", "https://127.0.0.1", "https://[::1]", "https://1234"} {
		if _, err := CallbackURL(raw); !errors.Is(err, errCallback) {
			t.Error(raw, err)
		}
	}
	for _, addr := range []string{"missing-port", "127.0.0.1:443", "[::1]:443"} {
		if conn, err := dialCallback(t.Context(), "tcp", addr); err == nil || conn != nil {
			t.Fatal(addr, err)
		}
	}
}

func TestCallbackPermitLifetimeAndRate(t *testing.T) {
	ctx := t.Context()
	s, r := eventFixture(t)
	req := CallbackRequest{URL: r.Delivery.URL, Secret: r.Delivery.Secret, MessageID: "message", SubscriptionID: "sub", Body: []byte("private")}
	c := s.Callbacks
	var calls int
	c.client.Transport = testhttp.Transport(func(r *http.Request) (*http.Response, error) {
		calls++
		if r.Header.Get("X-MCP-Subscription-Id") != "sub" || r.Header.Get("webhook-id") != "message" {
			t.Error("missing delivery identifiers")
		}
		return testhttp.JSON(202, "ok"), nil
	})
	if err := c.client.CheckRedirect(nil, nil); !errors.Is(err, http.ErrUseLastResponse) {
		t.Fatal(err)
	}
	permit := c.ReserveDelivery()
	if permit == nil {
		t.Fatal("no permit")
	}
	if _, err := c.Send(ctx, req, nil); !errors.Is(err, ErrThrottled) {
		t.Fatal(err)
	}
	req.Verification = true
	if _, err := c.Send(ctx, req, permit); err == nil {
		t.Fatal("verification consumed delivery permit")
	}
	req.Verification = false
	if _, err := NewCallbacks(1, 1, 1).Send(ctx, req, permit); err == nil {
		t.Fatal("accepted foreign permit")
	}
	res, err := c.Send(ctx, req, permit)
	if err != nil || res.Status != 202 || string(res.Body) != "ok" || strings.Contains(fmt.Sprint(req), req.Secret) || strings.Contains(fmt.Sprint(res), "ok") {
		t.Fatal(res, err)
	}
	if _, err := c.Send(ctx, req, permit); err == nil || calls != 1 {
		t.Fatal("reused permit", calls, err)
	}
	permit.Close()
	permit.Close()
	if len(c.flight) != 0 {
		t.Fatal("leaked delivery slot")
	}
	c.permits = 0
	c.refilled = time.Now()
	if c.ReserveDelivery() != nil || len(c.flight) != 0 {
		t.Fatal("throttled reservation retained a slot")
	}
	c.refilled = time.Now().Add(-time.Second)
	permit = c.ReserveDelivery()
	if permit == nil {
		t.Fatal("rate did not refill")
	}
	permit.Close()
}

func TestCallbackBodyBoundariesAndFailures(t *testing.T) {
	s, r := eventFixture(t)
	c := s.Callbacks
	req := CallbackRequest{URL: r.Delivery.URL, Secret: r.Delivery.Secret, Body: make([]byte, 262144)}
	var response string
	calls := 0
	c.client.Transport = testhttp.Transport(func(*http.Request) (*http.Response, error) {
		calls++
		if response == "" {
			return nil, io.ErrUnexpectedEOF
		}
		return testhttp.JSON(200, response), nil
	})
	response = strings.Repeat("x", 4096)
	if got, err := c.Send(t.Context(), req, nil); err != nil || len(got.Body) != 4096 {
		t.Fatal(err)
	}
	response += "x"
	if got, err := c.Send(t.Context(), req, nil); err == nil || got != nil {
		t.Fatal(err)
	}
	response = ""
	if _, err := c.Send(t.Context(), req, nil); !errors.Is(err, io.ErrUnexpectedEOF) {
		t.Fatal(err)
	}
	for _, change := range []func(*CallbackRequest){
		func(r *CallbackRequest) { r.URL = "invalid" },
		func(r *CallbackRequest) { r.Body = make([]byte, 262145) },
		func(r *CallbackRequest) { r.Secret = "bad" },
		func(r *CallbackRequest) { r.PreviousSecret = new("bad") },
	} {
		bad := req
		change(&bad)
		if _, err := c.Send(t.Context(), bad, nil); err == nil || calls != 3 || len(c.flight) != 0 {
			t.Fatal(err, calls)
		}
	}
	for _, n := range []int{23, 24, 64, 65} {
		for _, enc := range []*base64.Encoding{base64.StdEncoding, base64.RawStdEncoding} {
			secret := "whsec_" + enc.EncodeToString(make([]byte, n))
			_, err := Sign(secret, "id", "time", nil)
			if (err == nil) != (n >= 24 && n <= 64) {
				t.Fatal(n, err)
			}
		}
	}
	for _, bad := range []string{"whsec_!", "whsec_" + strings.Repeat("a", 91), req.Secret + "\n"} {
		if _, err := Sign(bad, "", "", nil); err == nil {
			t.Fatal("accepted invalid secret")
		}
	}
}

func TestSubscriptionVerificationFailures(t *testing.T) {
	for _, tc := range []struct {
		name   string
		status int
		body   string
		err    error
		reason string
	}{
		{"timeout", 0, "", context.DeadlineExceeded, "timeout"},
		{"failed", 0, "", io.ErrUnexpectedEOF, "challenge_failed"},
		{"redirect", 302, "{} ", nil, "challenge_failed"},
		{"early", 199, "{}", nil, "challenge_failed"},
		{"invalid JSON", 200, "{", nil, "challenge_failed"},
		{"wrong response", 200, `{"challenge":"wrong"}`, nil, "challenge_failed"},
		{"throttled", 0, "", nil, "callback_rate"},
		{"busy", 0, "", nil, "callback_rate"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			s, r := eventFixture(t)
			c := s.Callbacks
			c.client.Transport = testhttp.Transport(func(*http.Request) (*http.Response, error) {
				if tc.err != nil {
					return nil, tc.err
				}
				return testhttp.JSON(tc.status, tc.body), nil
			})
			if tc.name == "throttled" {
				c.permits = 0
				c.refilled = time.Now()
			}
			if tc.name == "busy" {
				for range cap(c.verifications) {
					c.verifications <- struct{}{}
				}
			}
			err := s.verify(t.Context(), "id", r.Delivery)
			var problem *ProtocolError
			if !errors.As(err, &problem) || (problem.Data["reason"] != tc.reason && problem.Data["limit"] != tc.reason) || len(c.flight) != 0 {
				t.Fatal(err)
			}
		})
	}
}

func TestSubscriptionOwnershipAndStoreErrors(t *testing.T) {
	s, r := eventFixture(t)
	ctx := t.Context()
	s.Audience = EventAudience{Product: true}
	v := &document.MCPEventSubscription{Name: AssetChanged, ResourceID: "asset"}
	d := &document.IntegrationWebhookDelivery{}
	if code, err := s.Deliver(ctx, v, d, nil); err != nil || code != 410 {
		t.Fatal(code, err)
	}
	offline := errors.New("offline")
	for _, tc := range []struct {
		allow  bool
		err    error
		status int
	}{{true, nil, 410}, {false, nil, 410}, {false, offline, 0}} {
		s.Ownership = func(_ context.Context, _ *mongo.Database, owner, name, id string) (bool, error) {
			if owner != "user" || name != AssetChanged || id != "asset" {
				t.Fatal(owner, name, id)
			}
			return tc.allow, tc.err
		}
		if code, err := s.Deliver(ctx, v, d, nil); !errors.Is(err, tc.err) || code != tc.status {
			t.Fatal(code, err)
		}
	}
	if err := s.RequireResource(ctx, EventAudience{Admin: true, Product: true}, AdminAttention, "wrong"); !errors.Is(err, eventDenied) {
		t.Fatal(err)
	}
	s.Audience = EventAudience{Operator: true}
	for _, change := range []func(*dto.Request){
		func(r *dto.Request) { r.Arguments = nil },
		func(r *dto.Request) { r.Arguments = map[string]any{"resourceId": "id", "extra": true} },
		func(r *dto.Request) { r.Arguments = map[string]any{"resourceId": ""} },
		func(r *dto.Request) { r.Arguments = map[string]any{"resourceId": " id"} },
		func(r *dto.Request) { r.Arguments = map[string]any{"resourceId": strings.Repeat("a", 201)} },
		func(r *dto.Request) { r.Delivery = nil },
		func(r *dto.Request) { r.Delivery = &dto.Delivery{Mode: "poll"} },
		func(r *dto.Request) { r.Delivery = &dto.Delivery{Mode: "webhook", URL: "invalid"} },
	} {
		invalid := r
		change(&invalid)
		if _, err := s.Subscribe(ctx, invalid); err == nil {
			t.Fatal("invalid subscription accepted")
		}
	}
	empty := mt.Rows("subscriptions")
	cached := mt.Rows("subscriptions", bson.M{"verifiedUntil": time.Now().Add(time.Minute)})
	duplicate := bson.D{{Key: "ok", Value: 0}, {Key: "code", Value: 11000}, {Key: "errmsg", Value: "conflict"}}
	for _, tail := range [][]bson.D{
		{mt.Failure()}, {countReply(0), mt.Failure()}, {countReply(0), countReply(0), mt.Failure()},
		{countReply(0), countReply(0), empty, mt.Failure()},
		{countReply(0), countReply(0), empty, countReply(0), mt.Failure()},
		{countReply(0), countReply(0), empty, countReply(0), cached, countReply(100)},
		{countReply(0), countReply(0), empty, countReply(0), cached, countReply(0), duplicate},
	} {
		f := mt.New(t, tail...)
		s.DB = f.DB
		if got, err := s.Subscribe(ctx, r); err == nil || got != nil || len(f.Commands) != len(tail) {
			t.Fatal(got, err, len(f.Commands))
		}
	}
	r.TtlMs = new(int64(0))
	s.DB = mt.New(t, countReply(0), countReply(0)).DB
	if _, err := s.Subscribe(ctx, r); err == nil {
		t.Fatal("zero TTL accepted")
	}
}

func TestCallbackResolutionAndFallback(t *testing.T) {
	first, second, private := netip.MustParseAddr("8.8.8.8"), netip.MustParseAddr("1.1.1.1"), netip.MustParseAddr("127.0.0.1")
	for _, tc := range []struct {
		name             string
		ips              []netip.Addr
		resolveErr, want error
		attempts         int
	}{
		{"lookup failure", nil, io.EOF, errCallback, 0},
		{"empty", nil, nil, errCallback, 0},
		{"mixed", []netip.Addr{first, private}, nil, errCallback, 0},
		{"failed dial", []netip.Addr{first}, nil, io.ErrClosedPipe, 1},
		{"fallback", []netip.Addr{first, second}, nil, nil, 2},
	} {
		t.Run(tc.name, func(t *testing.T) {
			calls := 0
			lookup := func(_ context.Context, network, host string) ([]netip.Addr, error) {
				if network != "ip" || host != "example.test" {
					t.Fatal(network, host)
				}
				return tc.ips, tc.resolveErr
			}
			left, right := net.Pipe()
			defer left.Close()
			defer right.Close()
			dial := func(_ context.Context, network, addr string) (net.Conn, error) {
				if network != "tcp" || addr != tc.ips[calls].String()+":443" {
					t.Fatal(network, addr)
				}
				calls++
				if calls == 1 {
					return nil, io.ErrClosedPipe
				}
				return left, nil
			}
			conn, err := connectCallback(t.Context(), "tcp", "example.test:443", lookup, dial)
			if !errors.Is(err, tc.want) || calls != tc.attempts || (tc.want == nil) != (conn == left) {
				t.Fatal(conn, err, calls)
			}
		})
	}
}

func TestCallbackRequestAndReadFailure(t *testing.T) {
	s, r := eventFixture(t)
	req := CallbackRequest{URL: r.Delivery.URL, Secret: r.Delivery.Secret}
	s.Callbacks.client.Transport = testhttp.Transport(func(*http.Request) (*http.Response, error) {
		return &http.Response{StatusCode: 200, Body: io.NopCloser(iotest.ErrReader(io.ErrUnexpectedEOF))}, nil
	})
	var missingContext context.Context
	if _, err := s.Callbacks.Send(missingContext, req, nil); err == nil || !strings.Contains(err.Error(), "nil Context") {
		t.Fatal(err)
	}
	if _, err := s.Callbacks.Send(t.Context(), req, nil); !errors.Is(err, io.ErrUnexpectedEOF) {
		t.Fatal(err)
	}
}
