// Package bootstrap owns the shared HTTP lifecycle and per-request Mongo selection.
package bootstrap

import (
	"cmp"
	"context"
	"encoding/json"
	"errors"
	"io"
	"log"
	"net"
	"net/http"
	"os"
	"os/signal"
	"runtime"
	"strings"
	"syscall"
	"time"

	"go.mongodb.org/mongo-driver/v2/mongo"
	"go.mongodb.org/mongo-driver/v2/mongo/options"

	"github.com/fssrepository/myscoutee-base/server/go/common/config/mongo"
	"github.com/fssrepository/myscoutee-base/server/go/common/controller"
	redisclient "github.com/fssrepository/myscoutee-base/server/go/common/redis"
	status "github.com/fssrepository/myscoutee-base/server/go/common/runtime"
)

type Databases struct {
	Redis      redisclient.Client
	Real, Demo *mongo.Database
	Changes    map[*mongo.Database]*mongoconfig.Changes
}

func (db Databases) Across(action func(*mongo.Database) error) error {
	err := action(db.Real)
	if db.Real != db.Demo {
		err = errors.Join(err, action(db.Demo))
	}
	return err
}

func AllowedDemo(r *http.Request) bool {
	if r == nil || !IsDemo(r) {
		return false
	}
	p := strings.TrimSpace(r.URL.Path)
	for _, prefix := range []string{"/admin", "/api/admin", "/operator", "/api/operator", "/metrics", "/shutdown"} {
		if strings.HasPrefix(p, prefix) {
			return false
		}
	}
	return p != ""
}

func ResolveDemo(r *http.Request, mcpDemo bool) bool {
	path := strings.TrimPrefix(r.URL.Path, "/api/")
	if path == "/media/private" || path == "media/private" {
		cookie, err := r.Cookie("myscoutee_media_session")
		return err == nil && strings.HasPrefix(cookie.Value, "demo.")
	}
	if strings.HasPrefix(r.URL.Path, "/mcp/oauth/") || strings.HasPrefix(path, "mcp/oauth/") || strings.HasPrefix(r.Header.Get("Authorization"), "Bearer mca_") {
		return mcpDemo
	}
	return strings.HasSuffix(r.URL.Path, "/auth/demo-users") || IsDemo(r)
}

func IsDemo(r *http.Request) bool {
	demo := func(s string) bool { return strings.EqualFold(strings.TrimSpace(s), "demo") }
	return demo(r.Header.Get("X-App-Session-Kind")) || demo(r.URL.Query().Get("sessionKind"))
}

func (db Databases) For(r *http.Request) *mongo.Database {
	if ResolveDemo(r, os.Getenv("SPRING_PROFILES_ACTIVE") != "prod" && !strings.EqualFold(os.Getenv("FIREBASE_ENABLED"), "true")) {
		return db.Demo
	}
	return db.Real
}

func clientOptions(name, uri string, prod bool) *options.ClientOptions {
	opts := options.Client().SetBSONOptions(&options.BSONOptions{DefaultDocumentM: true, ObjectIDAsHexString: true})
	if uri != "" {
		opts.ApplyURI(uri)
	} else {
		host := "localhost"
		if prod {
			host = "mongodb"
		}
		opts.SetHosts([]string{net.JoinHostPort(cmp.Or(os.Getenv("MONGODB_HOST"), host), cmp.Or(os.Getenv("MONGODB_PORT"), "27017"))})
		opts.SetAuth(options.Credential{AuthSource: name, Username: cmp.Or(os.Getenv("MONGODB_USERNAME"), os.Getenv("MONGO_APP_USERNAME"), "guest"), Password: cmp.Or(os.Getenv("MONGODB_PASSWORD"), os.Getenv("MONGO_APP_PASSWORD"), "guest")})
		if set := os.Getenv("MONGODB_REPLICA_SET"); set != "" {
			opts.SetReplicaSet(set)
		}
	}
	if opts.MaxPoolSize == nil {
		opts.SetMaxPoolSize(32)
	}
	return opts.SetServerSelectionTimeout(5 * time.Second)
}

func connect(name, uri string, prod bool) (*mongo.Database, error) {
	client, err := mongo.Connect(clientOptions(name, uri, prod))
	if err != nil {
		return nil, errors.New("invalid MongoDB configuration")
	}
	return client.Database(name), nil
}

// Reject matches the Spring error response without echoing query or request data.
func Reject(w http.ResponseWriter, r *http.Request, code int) {
	JSON(w, code, map[string]any{
		"timestamp": time.Now().UTC().Format("2006-01-02T15:04:05.000Z"),
		"status":    code, "error": http.StatusText(code), "path": r.URL.Path,
	})
}

// DecodeJSON requires one value followed by EOF, including when body is a
// MaxBytesReader. An empty body returns io.EOF for optional requests.
func DecodeJSON(body io.Reader, dst any) error {
	decoder := json.NewDecoder(body)
	if err := decoder.Decode(dst); err != nil {
		return err
	}
	if _, err := decoder.Token(); err != io.EOF {
		if err != nil {
			return err
		}
		return errors.New("expected a single JSON value")
	}
	return nil
}

func JSON(w http.ResponseWriter, code int, v any) {
	w.Header().Set("Content-Type", "application/json")
	w.WriteHeader(code)
	enc := json.NewEncoder(w)
	enc.SetEscapeHTML(false)
	if err := enc.Encode(v); err != nil {
		log.Print("response write failed")
	}
}

type Register func(context.Context, *http.ServeMux, Databases) error

func Run(defaultAPK string, register ...Register) error {
	return RunWithServer(defaultAPK, nil, register...)
}

// Serve separates the application and management listeners in a distributed build.
type Serve func(context.Context, *http.Server, http.Handler) error

func RunWithServer(defaultAPK string, serve Serve, register ...Register) error {
	log.Printf("Go scheduler GOMAXPROCS=%d", runtime.GOMAXPROCS(0))
	ctx, cancel := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
	defer cancel()
	prod := os.Getenv("SPRING_PROFILES_ACTIVE") == "prod"
	name, redis := "demo_db", "localhost"
	if prod {
		name, redis = "production_db", "redis"
	}
	name = cmp.Or(os.Getenv("MONGODB_DATABASE"), name)
	uri := os.Getenv("SPRING_MONGODB_URI")
	real, err := connect(name, uri, prod)
	if err != nil {
		return err
	}
	defer real.Client().Disconnect(context.Background())
	demo := real
	demoName := cmp.Or(os.Getenv("MONGODB_DEMO_DATABASE"), name)
	demoURI := os.Getenv("MONGODB_DEMO_URI")
	if demoName != name || demoURI != uri {
		demo, err = connect(demoName, demoURI, prod)
		if err != nil {
			return err
		}
		defer demo.Client().Disconnect(context.Background())
	}
	addr := net.JoinHostPort(cmp.Or(os.Getenv("SPRING_DATA_REDIS_HOST"), redis), cmp.Or(os.Getenv("SPRING_DATA_REDIS_PORT"), "6379"))
	redisConn := redisclient.New(addr)
	defer redisConn.Close()
	db := Databases{Real: real, Demo: demo, Redis: redisConn, Changes: map[*mongo.Database]*mongoconfig.Changes{real: {}, demo: {}}}
	healthy := func(parent context.Context) bool {
		check, stop := context.WithTimeout(parent, 3*time.Second)
		defer stop()
		return real.Client().Ping(check, nil) == nil && redisConn.Ready(check)
	}
	mux := http.NewServeMux()
	health := healthHandler(healthy)
	if serve == nil {
		mux.Handle("GET /health", health)
	}
	for _, routes := range register {
		if err := routes(ctx, mux, db); err != nil {
			return errors.New("failed to initialize server data")
		}
	}
	if os.Getenv("MONGODB_REPLICA_SET") != "" {
		for database, changes := range db.Changes {
			changes.Start(ctx, database)
		}
	}
	mux.HandleFunc("/", func(w http.ResponseWriter, r *http.Request) { w.WriteHeader(http.StatusUnauthorized) })
	mobile := controller.NewBuilds(defaultAPK)
	handler := http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		h := w.Header()
		h.Set("X-Content-Type-Options", "nosniff")
		h.Set("X-Frame-Options", "DENY")
		h.Set("Referrer-Policy", "strict-origin-when-cross-origin")
		h.Set("Permissions-Policy", "geolocation=(), microphone=(), camera=()")
		h.Set("Cache-Control", "no-cache, no-store, max-age=0, must-revalidate")
		if r.URL.Path != "/health" {
			mobile.Advertise(h, r.UserAgent())
		}
		req, stop := context.WithTimeout(r.Context(), 15*time.Second)
		defer stop()
		mux.ServeHTTP(w, r.WithContext(req))
	})
	srv := http.Server{Addr: ":" + cmp.Or(os.Getenv("SERVER_PORT"), "8080"), Handler: handler, ReadHeaderTimeout: 5 * time.Second, ReadTimeout: 15 * time.Second, WriteTimeout: 20 * time.Second, IdleTimeout: 60 * time.Second, MaxHeaderBytes: 8192}
	if serve != nil {
		return serve(ctx, &srv, health)
	}
	listener, err := net.Listen("tcp", srv.Addr)
	if err != nil {
		return err
	}
	defer listener.Close()
	return serveWithStatus(ctx, &srv, listener, healthy)
}

func serveWithStatus(ctx context.Context, srv *http.Server, listener net.Listener, healthy func(context.Context) bool) error {
	stopStatus, err := status.Start(ctx, healthy)
	if err != nil {
		return err
	}
	defer stopStatus()
	return serveHTTP(ctx, srv, listener)
}

func healthHandler(healthy func(context.Context) bool) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if !healthy(r.Context()) {
			JSON(w, 503, map[string]any{"status": "DOWN", "groups": []string{"liveness", "readiness"}})
			return
		}
		JSON(w, 200, map[string]any{"status": "UP", "groups": []string{"liveness", "readiness"}})
	})
}

func serveHTTP(ctx context.Context, srv *http.Server, listener net.Listener) error {
	ctx, cancel := context.WithCancel(ctx)
	defer cancel()
	stopped := make(chan struct{})
	go func() {
		<-ctx.Done()
		deadline, stop := context.WithTimeout(context.Background(), 15*time.Second)
		defer stop()
		srv.Shutdown(deadline)
		close(stopped)
	}()
	if err := srv.Serve(listener); !errors.Is(err, http.ErrServerClosed) {
		return err
	}
	<-stopped
	return nil
}
