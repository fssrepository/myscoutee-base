package runtime

import (
	"bytes"
	"cmp"
	"context"
	"encoding/json"
	"errors"
	"log"
	"net"
	"net/http"
	"net/url"
	"os"
	"regexp"
	"strings"
	"time"

	"github.com/fssrepository/myscoutee-base/server/go/common/util"
)

type publisher struct {
	client                                   *http.Client
	instance, endpoint, service, token, file string
}

func (p *publisher) send(ready bool) bool {
	token := strings.TrimSpace(p.token)
	if token == "" && strings.TrimSpace(p.file) != "" {
		raw, err := os.ReadFile(p.file)
		if err != nil {
			return false
		}
		token = strings.TrimSpace(string(raw))
		clear(raw)
	}
	if len(token) < 32 {
		return false
	}
	body, _ := json.Marshal(map[string]any{"instance": p.instance, "ready": ready})
	r, err := http.NewRequest("POST", p.endpoint, bytes.NewReader(body))
	if err != nil {
		return false
	}
	r.Header.Set("Content-Type", "application/json")
	r.Header.Set("X-MyScoutee-Service", p.service)
	r.Header.Set("Authorization", "Bearer "+token)
	res, err := p.client.Do(r)
	if err != nil {
		return false
	}
	defer res.Body.Close()
	return res.StatusCode == 204
}

func Start(parent context.Context, healthy func(context.Context) bool) (func(), error) {
	env := os.Getenv
	if !strings.EqualFold(env("MYSCOUTEE_RUNTIME_STATUS_ENABLED"), "true") {
		return func() {}, nil
	}
	p := publisher{instance: util.UUID(), endpoint: env("MYSCOUTEE_RUNTIME_STATUS_URL"), service: cmp.Or(env("MYSCOUTEE_RUNTIME_STATUS_SERVICE"), "profilemanagement"), token: env("MYSCOUTEE_RUNTIME_STATUS_TOKEN"), file: env("MYSCOUTEE_RUNTIME_STATUS_TOKEN_FILE")}
	u, err := url.Parse(p.endpoint)
	if err != nil || u.Hostname() == "" || u.User != nil || strings.Contains(p.endpoint, "#") || u.Scheme != "http" && u.Scheme != "https" || !regexp.MustCompile(`^[a-zA-Z0-9_-]{1,64}$`).MatchString(p.service) {
		return nil, errors.New("invalid runtime-status configuration")
	}
	p.client = statusClient()
	return p.start(parent, healthy), nil
}

func statusClient() *http.Client {
	return &http.Client{Timeout: time.Second, Transport: &http.Transport{DialContext: (&net.Dialer{Timeout: time.Second}).DialContext}, CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse }}
}

func (p *publisher) start(parent context.Context, healthy func(context.Context) bool) func() {
	ctx, stop := context.WithCancel(parent)
	done := make(chan struct{})
	go func() {
		defer close(done)
		defer p.client.CloseIdleConnections()
		defer p.send(false)
		available := true
		for ctx.Err() == nil {
			ready := healthy(ctx)
			if ctx.Err() != nil {
				return
			}
			if ok := p.send(ready); ok != available {
				available = ok
				log.Printf("runtime-status receiver available=%t", ok)
			}
			select {
			case <-ctx.Done():
				return
			case <-time.After(5 * time.Second):
			}
		}
	}()
	return func() { stop(); <-done }
}
