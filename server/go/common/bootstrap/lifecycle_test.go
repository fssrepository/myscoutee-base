package bootstrap

import (
	"context"
	"encoding/json"
	"errors"
	"net"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"
)

func TestBootstrapMongoOptions(t *testing.T) {
	for _, name := range []string{"MONGODB_HOST", "MONGODB_PORT", "MONGODB_REPLICA_SET", "MONGODB_USERNAME", "MONGODB_PASSWORD", "MONGO_APP_USERNAME", "MONGO_APP_PASSWORD"} {
		t.Setenv(name, "")
	}
	for _, tc := range []struct {
		prod bool
		host string
	}{{false, "localhost:27017"}, {true, "mongodb:27017"}} {
		opts := clientOptions("app", "", tc.prod)
		if len(opts.Hosts) != 1 || opts.Hosts[0] != tc.host || *opts.MaxPoolSize != 32 || opts.Auth.AuthSource != "app" || opts.Auth.Username != "guest" || *opts.ServerSelectionTimeout != 5*time.Second {
			t.Fatal("incorrect Mongo defaults", opts.Hosts)
		}
	}
	t.Setenv("MONGODB_HOST", "::1")
	t.Setenv("MONGODB_PORT", "27100")
	t.Setenv("MONGODB_REPLICA_SET", "local")
	t.Setenv("MONGO_APP_USERNAME", "app")
	t.Setenv("MONGODB_PASSWORD", "test")
	opts := clientOptions("data", "", true)
	if opts.Hosts[0] != "[::1]:27100" || *opts.ReplicaSet != "local" || opts.Auth.Username != "app" || opts.Auth.Password != "test" {
		t.Fatal("Mongo environment settings ignored")
	}
	opts = clientOptions("data", "mongodb://127.0.0.1:1/?maxPoolSize=9", true)
	if *opts.MaxPoolSize != 9 || opts.ReplicaSet != nil || opts.Auth != nil || opts.Hosts[0] != "127.0.0.1:1" {
		t.Fatal("URI settings overridden")
	}
}

func TestBootstrapManagementHealth(t *testing.T) {
	for _, tc := range []struct {
		ready  bool
		status string
		code   int
	}{{true, "UP", 200}, {false, "DOWN", 503}} {
		r := httptest.NewRequest("GET", "/health", nil)
		w := httptest.NewRecorder()
		healthHandler(func(ctx context.Context) bool {
			if ctx != r.Context() {
				t.Fatal("request context lost")
			}
			return tc.ready
		}).ServeHTTP(w, r)
		var result struct {
			Status string
			Groups []string
		}
		if err := json.Unmarshal(w.Body.Bytes(), &result); err != nil || w.Code != tc.code || result.Status != tc.status || strings.Join(result.Groups, ",") != "liveness,readiness" {
			t.Fatal(w.Code, w.Body.String(), err)
		}
	}
}

func TestBootstrapProductionDefaultsAndStartupFailures(t *testing.T) {
	t.Setenv("SPRING_PROFILES_ACTIVE", "prod")
	t.Setenv("MONGODB_DATABASE", "")
	t.Setenv("MONGODB_DEMO_DATABASE", "")
	t.Setenv("MONGODB_HOST", "127.0.0.1")
	t.Setenv("MONGODB_PORT", "1")
	t.Setenv("MONGODB_REPLICA_SET", "local")
	t.Setenv("SPRING_MONGODB_URI", "")
	t.Setenv("MONGODB_DEMO_URI", "")
	t.Setenv("SPRING_DATA_REDIS_HOST", "127.0.0.1")
	t.Setenv("SPRING_DATA_REDIS_PORT", "0")
	t.Setenv("SERVER_PORT", "invalid port")
	t.Setenv("MYSCOUTEE_RUNTIME_STATUS_ENABLED", "true")
	t.Setenv("MYSCOUTEE_RUNTIME_STATUS_URL", ":")
	init := func(_ context.Context, mux *http.ServeMux, db Databases) error {
		if db.Real.Name() != "production_db" || db.Real != db.Demo || len(db.Changes) != 1 {
			t.Fatal("unexpected database selection")
		}
		if _, pattern := mux.Handler(httptest.NewRequest("GET", "/health", nil)); pattern != "GET /health" {
			t.Fatal(pattern)
		}
		return nil
	}
	var addr *net.OpError
	if err := Run("", init); !errors.As(err, &addr) {
		t.Fatalf("listen failure: %v", err)
	}
	t.Setenv("SERVER_PORT", "0")
	if err := Run("", init); err == nil || !strings.Contains(err.Error(), "runtime-status") {
		t.Fatalf("invalid publisher: %v", err)
	}
	t.Setenv("MONGODB_DEMO_URI", "invalid-demo-uri")
	if err := Run("", init); err == nil || err.Error() != "invalid MongoDB configuration" {
		t.Fatal(err)
	}
}

type shutdownListener struct {
	closed chan struct{}
}

func (l *shutdownListener) Close() error {
	select {
	case <-l.closed:
	default:
		close(l.closed)
	}
	return nil
}
func (l *shutdownListener) Accept() (net.Conn, error) { <-l.closed; return nil, net.ErrClosed }
func (l *shutdownListener) Addr() net.Addr            { return &net.TCPAddr{} }

func TestServeHTTPShutdownAndListenerFailure(t *testing.T) {
	for _, cancelled := range []bool{false, true} {
		listener := &shutdownListener{closed: make(chan struct{})}
		ctx, cancel := context.WithTimeout(t.Context(), 2*time.Second)
		if cancelled {
			cancel()
		} else if err := listener.Close(); err != nil {
			cancel()
			t.Fatal(err)
		}
		t.Setenv("MYSCOUTEE_RUNTIME_STATUS_ENABLED", "false")
		err := serveWithStatus(ctx, &http.Server{}, listener, nil)
		cancel()
		if cancelled && err != nil || !cancelled && !errors.Is(err, net.ErrClosed) {
			t.Fatal(cancelled, err)
		}
	}
}

func TestJSONWriteFailureDoesNotExposeEncoderDetails(t *testing.T) {
	w := httptest.NewRecorder()
	JSON(w, http.StatusOK, map[string]any{"secret": make(chan string)})
	if w.Body.Len() != 0 || w.Code != http.StatusOK {
		t.Fatal(w.Code, w.Body.String())
	}
}
