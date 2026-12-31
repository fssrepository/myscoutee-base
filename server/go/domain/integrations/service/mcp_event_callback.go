package service

import (
	"bytes"
	"context"
	"crypto/hmac"
	"crypto/sha256"
	"encoding/base64"
	"errors"
	"io"
	"net"
	"net/http"
	"net/netip"
	"net/url"
	"regexp"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"time"

	"github.com/fssrepository/myscoutee-base/server/go/common/util"
)

var ErrThrottled = errors.New("callback throttled")
var errCallback = errors.New("invalid_callback_url")
var numericIP = regexp.MustCompile(`(?i)^(0x[0-9a-f]+|[0-9]+)(\.(0x[0-9a-f]+|[0-9]+))*$`)

func PublicAddress(ip netip.Addr) bool {
	ip = ip.Unmap()
	if !ip.IsGlobalUnicast() || ip.IsPrivate() || ip.Zone() != "" {
		return false
	}
	b := ip.AsSlice()
	x, y, z := b[0], b[1], b[2]
	if ip.Is4() {
		return x != 0 && x < 224 && !(x == 100 && y >= 64 && y <= 127) && !(x == 192 && (y == 0 || y == 88 && z == 99)) && !(x == 198 && (y == 18 || y == 19 || y == 51 && z == 100)) && !(x == 203 && y == 0 && z == 113)
	}
	return x&0xe0 == 0x20 && !(x == 0x20 && y == 1 && (z < 2 || z == 13 && b[3] == 184)) && !(x == 0x20 && y == 2) && !(x == 0x3f && y == 255 && z&0xf0 == 0)
}

func CallbackURL(s string) (*url.URL, error) {
	u, err := url.Parse(s)
	if err != nil || util.Length(s) > 2048 || strings.ContainsAny(s, "# \t\r\n") || u.Scheme != "https" || u.User != nil || u.Hostname() == "" || u.Port() != "" && u.Port() != "443" {
		return nil, errCallback
	}
	host := u.Hostname()
	if numericIP.MatchString(host) || strings.Contains(host, ":") {
		ip, err := netip.ParseAddr(host)
		if err != nil || !PublicAddress(ip) {
			return nil, errCallback
		}
	}
	return u, nil
}

// Resolve once, reject the whole set on any non-public result, and dial a validated IP.
func dialCallback(ctx context.Context, network, addr string) (net.Conn, error) {
	d := net.Dialer{Timeout: 5 * time.Second}
	return connectCallback(ctx, network, addr, net.DefaultResolver.LookupNetIP, d.DialContext)
}

func connectCallback(ctx context.Context, network, addr string,
	lookup func(context.Context, string, string) ([]netip.Addr, error),
	dial func(context.Context, string, string) (net.Conn, error),
) (net.Conn, error) {
	host, port, err := net.SplitHostPort(addr)
	if err != nil {
		return nil, err
	}
	ips, err := lookup(ctx, "ip", host)
	if err != nil || len(ips) == 0 {
		return nil, errCallback
	}
	for _, ip := range ips {
		if !PublicAddress(ip) {
			return nil, errCallback
		}
	}
	for _, ip := range ips {
		var conn net.Conn
		conn, err = dial(ctx, network, net.JoinHostPort(ip.String(), port))
		if err == nil {
			return conn, nil
		}
	}
	return nil, err
}

func Sign(secret, id, timestamp string, body []byte) (string, error) {
	raw, ok := strings.CutPrefix(secret, "whsec_")
	invalid := errors.New("invalid_signing_secret")
	if !ok || len(secret) > 96 || strings.ContainsAny(raw, "\r\n") {
		return "", invalid
	}
	enc := base64.RawStdEncoding
	if strings.Contains(raw, "=") {
		enc = base64.StdEncoding
	}
	key, err := enc.DecodeString(raw)
	defer clear(key)
	if err != nil || len(key) < 24 || len(key) > 64 {
		return "", invalid
	}
	mac := hmac.New(sha256.New, key)
	mac.Write([]byte(id + "." + timestamp + "."))
	mac.Write(body)
	return "v1," + base64.StdEncoding.EncodeToString(mac.Sum(nil)), nil
}

type Callbacks struct {
	mu                    sync.Mutex
	refilled              time.Time
	rate, burst, permits  float64
	flight, verifications chan struct{}
	client                *http.Client
}

func NewCallbacks(rate, burst, concurrent int) *Callbacks {
	burst = max(1, min(100, burst))
	concurrent = max(1, min(32, concurrent))
	tr := &http.Transport{DialContext: dialCallback, DisableKeepAlives: true, DisableCompression: true, MaxConnsPerHost: min(4, concurrent), TLSHandshakeTimeout: 5 * time.Second}
	return &Callbacks{refilled: time.Now(), rate: float64(max(1, min(100, rate))), burst: float64(burst), permits: float64(burst), flight: make(chan struct{}, concurrent), verifications: make(chan struct{}, 2), client: &http.Client{Transport: tr, Timeout: 10 * time.Second, CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse }}}
}

func (c *Callbacks) ratePermit() bool {
	c.mu.Lock()
	defer c.mu.Unlock()
	now := time.Now()
	c.permits = min(c.burst, c.permits+now.Sub(c.refilled).Seconds()*c.rate)
	c.refilled = now
	if c.permits < 1 {
		return false
	}
	c.permits--
	return true
}

type DeliveryPermit struct {
	client *Callbacks
	state  atomic.Int32
}

func (c *Callbacks) ReserveDelivery() *DeliveryPermit {
	select {
	case c.flight <- struct{}{}:
		if c.ratePermit() {
			return &DeliveryPermit{client: c}
		}
		<-c.flight
	default:
	}
	return nil
}

func (p *DeliveryPermit) Close() {
	if p.state.Swap(2) != 2 {
		<-p.client.flight
	}
}

type CallbackRequest struct {
	URL, SubscriptionID, MessageID, Secret string
	PreviousSecret                         *string
	Body                                   []byte
	Verification                           bool
}

type CallbackResponse struct {
	Status int
	Body   []byte
}

func (CallbackResponse) String() string { return "Response[redacted]" }
func (CallbackRequest) String() string  { return "CallbackRequest[redacted]" }
func (c *Callbacks) Send(ctx context.Context, v CallbackRequest, permit *DeliveryPermit) (*CallbackResponse, error) {
	u, err := CallbackURL(v.URL)
	if err != nil {
		return nil, err
	}
	if len(v.Body) > 262144 {
		return nil, errors.New("payload_too_large")
	}
	if permit == nil {
		if !c.ratePermit() {
			return nil, ErrThrottled
		}
		if v.Verification {
			select {
			case c.verifications <- struct{}{}:
				defer func() { <-c.verifications }()
			default:
				return nil, ErrThrottled
			}
		}
		select {
		case c.flight <- struct{}{}:
			defer func() { <-c.flight }()
		default:
			return nil, ErrThrottled
		}
	} else if v.Verification || permit.client != c || !permit.state.CompareAndSwap(0, 1) {
		return nil, errors.New("invalid_delivery_permit")
	}
	ts := strconv.FormatInt(time.Now().Unix(), 10)
	signature, err := Sign(v.Secret, v.MessageID, ts, v.Body)
	if err != nil {
		return nil, err
	}
	if v.PreviousSecret != nil {
		previous, err := Sign(*v.PreviousSecret, v.MessageID, ts, v.Body)
		if err != nil {
			return nil, err
		}
		signature += " " + previous
	}
	r, err := http.NewRequestWithContext(ctx, "POST", u.String(), bytes.NewReader(v.Body))
	if err != nil {
		return nil, err
	}
	for key, value := range map[string]string{"webhook-id": v.MessageID, "webhook-timestamp": ts, "webhook-signature": signature, "X-MCP-Subscription-Id": v.SubscriptionID, "Accept": "application/json", "Content-Type": "application/json"} {
		r.Header.Set(key, value)
	}
	res, err := c.client.Do(r)
	if err != nil {
		return nil, err
	}
	defer res.Body.Close()
	data, err := io.ReadAll(io.LimitReader(res.Body, 4097))
	if err != nil {
		return nil, err
	}
	if len(data) > 4096 {
		return nil, errors.New("response_too_large")
	}
	return &CallbackResponse{res.StatusCode, data}, nil
}
