package controller

import (
	"cmp"
	"context"
	"errors"
	"net"
	"net/http"
	"os"
	"strconv"
	"strings"
	"sync"

	"go.mongodb.org/mongo-driver/v2/bson"
	"go.mongodb.org/mongo-driver/v2/mongo"

	"github.com/fssrepository/myscoutee-base/server/go/common/bootstrap"
	"github.com/fssrepository/myscoutee-base/server/go/common/security/media"
	"github.com/fssrepository/myscoutee-base/server/go/domain/accounts/api"
	"github.com/fssrepository/myscoutee-base/server/go/domain/accounts/security/firebase"
	"github.com/fssrepository/myscoutee-base/server/go/domain/accounts/service"
	localization "github.com/fssrepository/myscoutee-base/server/go/domain/localization/service"
	notification "github.com/fssrepository/myscoutee-base/server/go/domain/notifications/api"
	outbox "github.com/fssrepository/myscoutee-base/server/go/domain/notifications/service"
	"github.com/fssrepository/myscoutee-base/server/go/domain/platform/config"
	password "github.com/fssrepository/myscoutee-base/server/go/domain/platform/security/bootstrap"
	platform "github.com/fssrepository/myscoutee-base/server/go/domain/platform/service"
)

type Auth struct {
	labels        map[*mongo.Database]*localization.Cache
	Notifications outbox.Routing
	Workspace     func(context.Context, service.Accounts, *service.Principal, *http.Request) int
	db            bootstrap.Databases
	limit         int
	config        *config.Runtime
	passwords     *password.Bootstrap
	verifier      *firebase.FirebaseVerifier
	verifierLock  sync.Mutex
	Firebase      *platform.DeploymentFirebaseRuntime
	settings      map[*mongo.Database]*platform.Settings
}

func NewAuth(ctx context.Context, db bootstrap.Databases, labels map[*mongo.Database]*localization.Cache) (*Auth, error) {
	limit, err := strconv.Atoi(cmp.Or(os.Getenv("AUTH_MAX_ACTIVE_SESSIONS"), "-1"))
	if err != nil || limit != -1 && limit < 1 {
		return nil, errors.New("invalid max-active-sessions")
	}
	runtime := config.LoadRuntime()
	client, err := platform.NewDeploymentFirebaseRuntime(ctx, db.Real, db.Changes[db.Real], runtime)
	if err != nil {
		return nil, err
	}
	a := &Auth{db: db, labels: labels, limit: limit, config: runtime, passwords: &password.Bootstrap{Config: runtime}, settings: make(map[*mongo.Database]*platform.Settings)}
	a.Firebase = client
	for db, changes := range db.Changes {
		a.settings[db] = platform.NewSettings(ctx, db, changes)
	}
	return a, nil
}

func (a *Auth) FirebaseEnabled() bool { return a.config.FirebaseEnabled() }

func (a *Auth) MCPRealm() service.Accounts {
	if a.config.MCPDemoEnabled() {
		return a.forDatabase(a.db.Demo, true)
	}
	return a.forDatabase(a.db.Real, false)
}

func (a *Auth) Select(r *http.Request) service.Accounts {
	return a.forDatabase(a.db.For(r), bootstrap.IsDemo(r))
}

func (a *Auth) RolePublishers() []outbox.RolePublisher {
	publishers := []outbox.RolePublisher{a.forDatabase(a.db.Real, false).Roles()}
	if a.db.Real != a.db.Demo {
		publishers = append(publishers, a.forDatabase(a.db.Demo, true).Roles())
	}
	return publishers
}

func (a *Auth) forDatabase(db *mongo.Database, demo bool) service.Accounts {
	return service.Accounts{Notifications: a.Notifications, Sessions: service.Sessions{DB: db, Demo: demo, Limit: a.limit}, Config: a.config, Passwords: a.passwords, VerifyToken: a.verifyToken, Settings: a.settings[db]}
}

// AccountEvent sends only fixed outcomes to the gateway. Never include a user or campaign identifier.
func AccountEvent(w http.ResponseWriter, event string) {
	if os.Getenv("MYSCOUTEE_CAMPAIGN_MEASUREMENT") == "true" {
		w.Header().Set("X-MyScoutee-Account-Event", event)
	}
}

func (a *Auth) login(w http.ResponseWriter, r *http.Request) {
	var request service.LoginRequest
	id := r.Header.Get(api.SessionHeader)
	if id == "" || bootstrap.DecodeJSON(http.MaxBytesReader(w, r.Body, 16384), &request) != nil {
		bootstrap.Reject(w, r, 400)
		return
	}
	accounts := a.Select(r)
	p, status, err := accounts.LoginProof(r, request)
	if err != nil || p == nil {
		bootstrap.Reject(w, r, status)
		return
	}
	host, _, _ := net.SplitHostPort(r.RemoteAddr)
	l := service.Login{UserID: p.UserID, SessionID: id, AttemptID: request.AttemptID, Provider: p.Provider, Agent: r.UserAgent(), Address: host, AlertPath: p.AlertPath(), EmailVerified: p.Verified, Profile: p.SessionProfile()}
	result, err := accounts.Register(r.Context(), l, a.loginAlert(r, accounts, p))
	a.writeLogin(w, r, accounts, p, status, result, err)
}

func (a *Auth) loginAlert(r *http.Request, accounts service.Accounts, p *service.Principal) service.NotifyOnce {
	return func(ctx context.Context, op string, i notification.NotificationIntent) error {
		if p.User == nil {
			return nil
		}
		if title := a.RequestMessage(accounts.DB, r, i.Payload["notification_title_key"]); title != nil {
			i.Title = *title
		}
		if body := a.RequestMessage(accounts.DB, r, i.Payload["notification_message_key"]); body != nil {
			i.Body = strings.ReplaceAll(*body, "{clientLabel}", i.Payload["clientLabel"])
		}
		_, err := (outbox.Outbox{Routing: a.Notifications, DB: accounts.DB, Demo: accounts.Demo, Firebase: a.config.FirebaseEnabled()}).EnqueueOnce(ctx, op, i)
		return err
	}
}

func (a *Auth) writeLogin(w http.ResponseWriter, r *http.Request, accounts service.Accounts, p *service.Principal, status int, result service.LoginResult, err error) {

	if err != nil {
		switch {
		case errors.Is(err, service.ErrLoginID):
			bootstrap.Reject(w, r, 400)
		case errors.Is(err, service.ErrLoginIdentity):
			w.WriteHeader(409)
		case errors.Is(err, service.ErrInactive):
			w.WriteHeader(401)
		default:
			w.WriteHeader(503)
		}
		return
	}
	w.Header().Set("Cache-Control", "no-store")
	w.Header().Set("Pragma", "no-cache")
	if !result.Accepted {
		result.Message = a.RequestMessage(accounts.DB, r, "account.login.session.limit")
		status = 409
	} else if !p.Admin && !p.Operator {
		switch {
		case accounts.Demo:
			AccountEvent(w, "demo")
		case p.NewAccount:
			AccountEvent(w, "new")
		default:
			AccountEvent(w, "returning")
		}
	}
	bootstrap.JSON(w, status, result)
}

type AuthHandler func(http.ResponseWriter, *http.Request, service.Accounts, *service.Principal)

func (a *Auth) RequireOperator(next AuthHandler) http.HandlerFunc {
	return a.Require(func(w http.ResponseWriter, r *http.Request, a service.Accounts, p *service.Principal) {
		if !p.Operator || a.Demo && p.User["operator"] != true {
			w.WriteHeader(403)
			return
		}
		next(w, r, a, p)
	})
}

func (a *Auth) Require(next AuthHandler) http.HandlerFunc {
	return func(w http.ResponseWriter, r *http.Request) {
		accounts := a.Select(r)
		p, err := accounts.Identify(r)
		if err != nil {
			if errors.Is(err, service.ErrInactive) {
				w.WriteHeader(401)
			} else {
				w.WriteHeader(503)
			}
			return
		}
		if err = media.IssueForProfileRead(w, r, accounts.Demo, &p.AuthenticatedActor, accounts.Sessions); err != nil {
			w.WriteHeader(503)
			return
		}
		if a.Workspace != nil && p.User != nil {
			if code := a.Workspace(r.Context(), accounts, p, r); code != 0 {
				w.WriteHeader(code)
				return
			}
		}
		next(w, r, accounts, p)
	}
}

func (a *Auth) RequestMessage(db *mongo.Database, r *http.Request, key string) *string {
	return a.labels[db].Messages(r.Context(), r.Header.Get("Accept-Language")).RequestMessage(r.Header.Get("Accept-Language"), key)
}

func (a *Auth) logout(w http.ResponseWriter, r *http.Request, accounts service.Accounts, p *service.Principal) {
	if r.Body != nil && r.ContentLength != 0 {
		var input struct {
			UserID string `json:"userId"`
		}
		if bootstrap.DecodeJSON(http.MaxBytesReader(w, r.Body, 16384), &input) != nil {
			w.WriteHeader(400)
			return
		}
	}
	profile, _ := p.User["userId"].(string)
	profile = strings.TrimSpace(profile)
	if profile == "" {
		bootstrap.JSON(w, 200, bson.M{"submitted": false, "message": a.RequestMessage(accounts.DB, r, "account.logout.error")})
		return
	}
	if err := accounts.Logout(r.Context(), p.UserID, profile, p.SessionID); err != nil {
		w.WriteHeader(503)
		return
	}
	bootstrap.JSON(w, 200, bson.M{"submitted": true, "message": nil})
}

type Profile func(context.Context, service.Accounts, *service.Principal, *http.Request, bson.M) error

func (a *Auth) Register(mux *http.ServeMux, profile Profile) {
	mux.HandleFunc("GET /auth/eligibility", eligibility(a.db, a.labels))
	mux.HandleFunc("POST /auth/session/login", a.login)
	mux.HandleFunc("PATCH /auth/me/profile", a.Require(interfaceMode))
	mux.HandleFunc("POST /auth/me/logout", a.Require(a.logout))
	read := a.Require(func(w http.ResponseWriter, r *http.Request, accounts service.Accounts, p *service.Principal) {
		extended := r.URL.Path == "/auth/me/profile-ext"
		if extended {
			w.Header().Set("Cache-Control", "no-store")
			if code := loadedLocation(r, accounts, p); code != 0 {
				w.WriteHeader(code)
				return
			}
		}
		response := p.Profile(r.URL.Query().Get("userId"))
		if response == nil {
			return
		}
		if profile != nil {
			if err := profile(r.Context(), accounts, p, r, response); err != nil {
				if errors.Is(err, mongo.ErrNoDocuments) {
					w.WriteHeader(401)
					return
				}
				w.WriteHeader(http.StatusServiceUnavailable)
				return
			}
		}
		if extended && profile == nil {
			counters := response["counterOverrides"]
			delete(response, "counterOverrides")
			response = bson.M{"profileExt": bson.M{"profile": response}, "counterOverrides": counters}
		}
		bootstrap.JSON(w, 200, response)
	})
	mux.HandleFunc("GET /auth/me", read)
	mux.HandleFunc("GET /auth/me/profile-ext", read)
}

func (a *Auth) verifyToken(ctx context.Context, demo bool, token string) (*firebase.FirebaseCredential, error) {
	project, err := a.Firebase.AuthenticationProject(ctx, demo)
	if err != nil {
		return nil, err
	}
	a.verifierLock.Lock()
	if a.verifier == nil || a.verifier.ProjectID != project {
		a.verifier = &firebase.FirebaseVerifier{ProjectID: project}
	}
	verifier := a.verifier
	a.verifierLock.Unlock()
	return verifier.Verify(ctx, token)
}
