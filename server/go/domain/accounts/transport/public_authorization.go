package transport

import (
	"context"
	"crypto/rand"
	"crypto/subtle"
	"encoding/base64"
	"errors"
	"net"
	"net/http"
	"os"
	"path"
	"slices"
	"strings"
	"time"

	"github.com/fssrepository/myscoutee-base/server/go/common/bootstrap"
	media "github.com/fssrepository/myscoutee-base/server/go/common/security/media"
	support "github.com/fssrepository/myscoutee-base/server/go/common/transport"
	access "github.com/fssrepository/myscoutee-base/server/go/domain/access/transport"
	"github.com/fssrepository/myscoutee-base/server/go/domain/accounts/api"
	"github.com/fssrepository/myscoutee-base/server/go/domain/accounts/controller"
	"github.com/fssrepository/myscoutee-base/server/go/domain/accounts/dto"
	"github.com/fssrepository/myscoutee-base/server/go/domain/accounts/service"
	"go.mongodb.org/mongo-driver/v2/bson"
)

func publicEntry(r *http.Request) bool {
	switch r.URL.Path {
	case "/landing/content", "/landing/articles", "/landing/sitemap.xml", "/landing/robots.txt", "/help/active", "/privacy/active", "/terms/active", "/explanation/active", "/media/public", "/i18n/bundle":
		return r.Method == "GET" || r.Method == "HEAD"
	case "/public/email/unsubscribe", "/public/email/unsubscribe/status", "/payment-methods/registrations/callback", "/payment/webhooks/stripe", "/payment/webhooks/barion":
		return true
	}
	if (r.Method == "GET" || r.Method == "HEAD") && strings.HasPrefix(r.URL.Path, "/landing/pages/") {
		home, _ := path.Match("/landing/pages/*/*", r.URL.Path)
		article, _ := path.Match("/landing/pages/*/*/articles/*", r.URL.Path)
		return home || article
	}
	return false
}

func (i Issuer) exchange(w http.ResponseWriter, r *http.Request, auth *controller.Auth) {
	h := r.Header
	client, nonce, method, peer := h.Get(access.ClientHeader), h.Get(access.NonceHeader), h.Get(access.MethodHeader), h.Get(access.PeerHeader)
	policy, ok := i.clients[client]
	audience := access.Audience(client)
	for _, key := range []string{access.ClientHeader, access.NonceHeader, access.MethodHeader, access.PeerHeader, access.TokenHeader} {
		if len(h.Values(key)) != 1 {
			w.WriteHeader(401)
			return
		}
	}
	if r.Method != "POST" || !ok || !slices.Contains(policy.Audiences, audience) || !slices.Contains([]string{"GET", "HEAD", "OPTIONS", "POST", "PUT", "PATCH", "DELETE"}, method) ||
		!credential.MatchString(nonce) || len(nonce) != 43 || net.ParseIP(peer) == nil ||
		subtle.ConstantTimeCompare([]byte(policy.Token), []byte(h.Get(access.TokenHeader))) != 1 {
		w.WriteHeader(401)
		return
	}
	req := r.Clone(r.Context())
	req.Method, req.RemoteAddr = method, peer
	accounts := auth.Select(req)
	result := access.Result{Mode: support.Real}
	if req.URL.Path == "/media/private" {
		accounts.Demo = bootstrap.ResolveDemo(req, false)
	}
	if accounts.Demo {
		result.Mode = support.Demo
	}
	if req.URL.Path == "/media/private" {
		viewer, err := media.AuthenticateMedia(req, accounts.Demo, accounts.Sessions)
		if err != nil {
			w.WriteHeader(503)
			return
		}
		if viewer == "" {
			w.WriteHeader(401)
			return
		}
		result.MediaUserID = &viewer
	} else if !publicEntry(req) {
		principal, err := accounts.Identify(req)
		if err != nil {
			if errors.Is(err, service.ErrInactive) {
				w.WriteHeader(401)
			} else {
				w.WriteHeader(503)
			}
			return
		}
		if principal.User == nil || principal.UserID == "" {
			w.WriteHeader(401)
			return
		}
		if auth.Workspace != nil {
			if code := auth.Workspace(req.Context(), accounts, principal, req); code != 0 {
				w.WriteHeader(code)
				return
			}
		}
		proof, err := i.issue(principal, result.Mode, Operation{Audience: audience, Method: method, Path: req.URL.RequestURI()}, []byte(nonce))
		if err != nil {
			w.WriteHeader(503)
			return
		}
		result.Actor = &proof
	}
	bootstrap.JSON(w, 200, result)
}

func Owner(next http.Handler, auth *controller.Auth) (http.Handler, error) {
	i, err := NewIssuer()
	if err != nil {
		return nil, err
	}
	broker, err := i.deviceBroker()
	if err != nil {
		return nil, err
	}
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path == Delegation {
			broker.ServeHTTP(w, r)
			return
		}
		for _, key := range []string{access.ClientHeader, access.NonceHeader, access.TokenHeader, access.PeerHeader, access.MethodHeader} {
			if len(r.Header.Values(key)) > 0 {
				w.Header().Set("Cache-Control", "no-store")
				i.exchange(w, r, auth)
				return
			}
		}
		next.ServeHTTP(w, r)
	}), nil
}

func Consumer(ctx context.Context, name string, next http.Handler) (http.Handler, error) {
	verifier, err := NewVerifier()
	if err != nil {
		return nil, err
	}
	client, err := support.NewClient(os.Getenv("MYSCOUTEE_DELEGATION_URL"), os.Getenv("MYSCOUTEE_DELEGATION_CLIENT_TOKEN"), os.Getenv("MYSCOUTEE_DELEGATION_ALLOW_INSECURE_HTTP") == "true", time.Second, 3*time.Second)
	if err != nil {
		return nil, err
	}
	context.AfterFunc(ctx, client.Close)
	return consumerHandler(name, next, client, verifier), nil
}

func consumerHandler(name string, next http.Handler, client *support.Client, verifier *Verifier) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if strings.HasPrefix(r.URL.Path, "/_internal/") {
			next.ServeHTTP(w, r)
			return
		}
		var raw [32]byte
		rand.Read(raw[:])
		nonce := base64.RawURLEncoding.EncodeToString(raw[:])
		result, err := access.Authorize(r.Context(), client, name, nonce, r)
		if err != nil {
			var remote *support.RemoteError
			if errors.As(err, &remote) && (remote.Status == 401 || remote.Status == 403) {
				w.WriteHeader(remote.Status)
			} else {
				w.WriteHeader(503)
			}
			return
		}
		demo := bootstrap.IsDemo(r)
		if r.URL.Path == "/media/private" {
			demo = bootstrap.ResolveDemo(r, false)
		}
		if (result.Mode == support.Demo) != demo {
			w.WriteHeader(403)
			return
		}
		if r.URL.Path == "/media/private" {
			if result.MediaUserID == nil {
				w.WriteHeader(401)
				return
			}
			r = media.WithViewer(r, *result.MediaUserID, demo)
		} else if result.Actor != nil {
			op := Operation{Audience: access.Audience(name), Method: r.Method, Path: r.URL.RequestURI()}
			c, err := verifier.verify(*result.Actor, result.Mode, op, []byte(nonce))
			if err != nil {
				w.WriteHeader(503)
				return
			}
			row := bson.M{"userId": c.Subject, "email": *c.Email}
			if *c.HasAccount {
				row["accountUserId"] = *c.Account
			}
			if *c.HasWorkspace {
				row["workspaceGroupId"] = *c.Workspace
			}
			actor := api.AuthenticatedActor{UserID: c.Subject, Email: *c.Email, Authorities: c.Authorities, Identity: &dto.ProfileIdentityDTO{UserID: c.Subject, AccountUserID: *c.Account, WorkspaceGroupID: *c.Workspace}}
			principal := &service.Principal{AuthenticatedActor: actor, User: row, Admin: slices.Contains(c.Authorities, "A"), Operator: slices.Contains(c.Authorities, "O")}
			r = service.WithDelegatedActor(r, principal)
			if r.URL.Path == devicePath {
				r = r.WithContext(context.WithValue(r.Context(), deviceKey{}, parentProof{client, *result.Actor, nonce, r.URL.RequestURI()}))
			}
		} else if !publicEntry(r) {
			w.WriteHeader(401)
			return
		}
		next.ServeHTTP(w, r)
	})
}
