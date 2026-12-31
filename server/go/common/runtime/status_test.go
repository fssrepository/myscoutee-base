package runtime

import (
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"testing/synctest"
	"time"

	"github.com/fssrepository/myscoutee-base/server/go/internal/testhttp"
)

const prefix = "MYSCOUTEE_RUNTIME_STATUS_"

func TestStatusConfiguration(t *testing.T) {
	t.Setenv(prefix+"ENABLED", "false")
	stop, err := Start(t.Context(), nil)
	if err != nil {
		t.Fatal(err)
	}
	stop()
	t.Setenv(prefix+"ENABLED", "TRUE")
	for _, tc := range []struct{ url, service string }{
		{"%", "app"}, {"https:///path", "app"}, {"https://user@example.test", "app"}, {"http://example.test#", "app"}, {"ftp://example.test", "app"}, {"https://example.test", "bad service"},
	} {
		t.Setenv(prefix+"URL", tc.url)
		t.Setenv(prefix+"SERVICE", tc.service)
		if stop, err := Start(t.Context(), func(context.Context) bool { return false }); err == nil {
			stop()
			t.Error(tc)
		}
	}
}

func TestRuntimeReportsHealthAndShutdownFromSameInstance(t *testing.T) {
	type state struct {
		Instance string
		Ready    bool
	}
	records := make(chan state, 5)
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		var s state
		if r.Method != "POST" || r.Header.Get("Authorization") != "Bearer "+strings.Repeat("x", 32) || r.Header.Get("X-MyScoutee-Service") != "identity" || json.NewDecoder(r.Body).Decode(&s) != nil {
			t.Error("wrong status request")
		}
		records <- s
		w.WriteHeader(204)
	}))
	t.Cleanup(server.Close)
	t.Setenv(prefix+"ENABLED", "true")
	t.Setenv(prefix+"TOKEN", strings.Repeat("x", 32))
	t.Setenv(prefix+"SERVICE", "identity")
	t.Setenv(prefix+"URL", server.URL)
	receive := func() state {
		t.Helper()
		select {
		case s := <-records:
			return s
		case <-time.After(3 * time.Second):
			t.Fatal("missing status")
			return state{}
		}
	}
	stop, err := Start(t.Context(), func(context.Context) bool { return true })
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(stop)
	first := receive()
	stop()
	last := receive()
	if first.Instance == "" || first.Instance != last.Instance || !first.Ready || last.Ready {
		t.Fatal(first, last)
	}
	parent, cancel := context.WithCancel(t.Context())
	entered := make(chan struct{})
	end, err := Start(parent, func(ctx context.Context) bool { close(entered); <-ctx.Done(); return true })
	if err != nil {
		t.Fatal(err)
	}
	defer cancel()
	<-entered
	cancel()
	end()
	if shutdown := receive(); shutdown.Ready || shutdown.Instance == first.Instance || len(records) != 0 {
		t.Fatal(shutdown)
	}
}

func TestRuntimeCredentialFileRecoveryAndRotation(t *testing.T) {
	file := filepath.Join(t.TempDir(), "token")
	var calls int
	want := strings.Repeat("a", 32)
	p := publisher{endpoint: "https://owner.test/status", file: file, client: &http.Client{Transport: testhttp.Transport(func(r *http.Request) (*http.Response, error) {
		calls++
		if r.Header.Get("Authorization") != "Bearer "+want {
			t.Error("stale status credential")
		}
		switch calls {
		case 1:
			return nil, errors.New("offline")
		case 2:
			return testhttp.JSON(200, ""), nil
		}
		return testhttp.JSON(204, ""), nil
	})}}
	if p.send(true) {
		t.Fatal("missing credential accepted")
	}
	write := func(v string) {
		if err := os.WriteFile(file, []byte(v+"\n"), 0600); err != nil {
			t.Fatal(err)
		}
	}
	write("short")
	if p.send(true) || calls != 0 {
		t.Fatal("short credential accepted")
	}
	write(want)
	if p.send(false) {
		t.Fatal("transport failure acknowledged")
	}
	if p.send(false) {
		t.Fatal("HTTP 200 acknowledged instead of 204")
	}
	if !p.send(true) {
		t.Fatal("HTTP 204 was not acknowledged")
	}
	want = strings.Repeat("b", 32)
	write(want)
	if !p.send(false) || calls != 4 {
		t.Fatal("missing rotated credential")
	}
	p.endpoint = "%"
	if p.send(true) {
		t.Fatal("invalid endpoint accepted")
	}
	p.token, p.file = "", ""
	if p.send(false) {
		t.Fatal("missing status credential accepted")
	}
}

func TestPublisherRetriesAndStopsOnCancellation(t *testing.T) {
	if statusClient().CheckRedirect(nil, nil) != http.ErrUseLastResponse {
		t.Fatal("followed redirect")
	}
	synctest.Test(t, func(t *testing.T) {
		ctx, cancel := context.WithCancel(t.Context())
		defer cancel()
		calls := 0
		p := publisher{client: statusClient(), endpoint: "https://status.test", token: strings.Repeat("x", 32)}
		p.client.Transport = testhttp.Transport(func(r *http.Request) (*http.Response, error) {
			r.Body.Close()
			calls++
			if calls == 1 {
				return testhttp.JSON(503, ""), nil
			}
			return testhttp.JSON(204, ""), nil
		})
		stop := p.start(ctx, func(context.Context) bool { return true })
		synctest.Wait()
		time.Sleep(5 * time.Second)
		synctest.Wait()
		stop()
		if calls != 3 {
			t.Fatal(calls)
		}
		cancel()
		stop = p.start(ctx, func(context.Context) bool { t.Error("polled after shutdown"); return true })
		stop()
		if calls != 4 {
			t.Fatal(calls)
		}
	})
}
