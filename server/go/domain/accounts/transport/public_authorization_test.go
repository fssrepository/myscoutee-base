package transport

import (
	"context"
	"encoding/base64"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"

	"github.com/fssrepository/myscoutee-base/server/go/common/security/media"
	support "github.com/fssrepository/myscoutee-base/server/go/common/transport"
	access "github.com/fssrepository/myscoutee-base/server/go/domain/access/transport"
	"github.com/fssrepository/myscoutee-base/server/go/domain/accounts/api"
	"github.com/fssrepository/myscoutee-base/server/go/domain/accounts/service"
	"github.com/fssrepository/myscoutee-base/server/go/internal/accounttest"
	mt "github.com/fssrepository/myscoutee-base/server/go/internal/mongotest"
	"github.com/fssrepository/myscoutee-base/server/go/internal/testhttp"
	"go.mongodb.org/mongo-driver/v2/bson"
)

func TestAuthorizationOwnerRejectsInvalidExchangeBeforeLookup(t *testing.T) {
	token := delegationKeys(t)
	auth, db := accounttest.New(t)
	owner, err := Owner(http.NotFoundHandler(), auth)
	if err != nil {
		t.Fatal(err)
	}
	accountStatus(t, owner, httptest.NewRequest("GET", "/local", nil), 404)
	accountStatus(t, owner, exchangeRequest(token, "/landing/articles"), 200)
	accountStatus(t, owner, accountRequest(t, Delegation, token, DelegationRequest{}), 400)
	signer, err := NewIssuer()
	if err != nil {
		t.Fatal(err)
	}
	policy := signer.clients["chat"]
	policy.Audiences = nil
	signer.clients["chat"] = policy
	w := httptest.NewRecorder()
	signer.exchange(w, exchangeRequest(token, "/auth/me"), auth)
	if w.Code != 401 {
		t.Fatal(w.Code)
	}
	for _, tc := range []struct{ header, value string }{
		{access.ClientHeader, "unknown"}, {access.MethodHeader, "TRACE"}, {access.NonceHeader, "!"}, {access.NonceHeader, token + "x"},
		{access.PeerHeader, "bad"}, {access.TokenHeader, "wrong"}, {"duplicate", ""}, {"method", ""},
	} {
		r := exchangeRequest(token, "/auth/me")
		switch tc.header {
		case "duplicate":
			r.Header.Add(access.PeerHeader, "127.0.0.1")
		case "method":
			r.Method = "GET"
		default:
			r.Header.Set(tc.header, tc.value)
		}
		if w := accountStatus(t, owner, r, 401); w.Header().Get("Cache-Control") != "no-store" {
			t.Fatal("cacheable rejection")
		}
	}
	if len(db.Commands) != 1 {
		t.Fatal("unauthorized exchange reached user storage")
	}
}

func exchangeRequest(token, path string) *http.Request {
	r := httptest.NewRequest("POST", path, nil)
	r.Header.Set(access.ClientHeader, "chat")
	r.Header.Set(access.TokenHeader, token)
	r.Header.Set(access.NonceHeader, strings.Repeat("n", 43))
	r.Header.Set(access.MethodHeader, "GET")
	r.Header.Set(access.PeerHeader, "::1")
	return r
}

func TestAuthorizationOwnerRespectsIdentityWorkspaceAndMedia(t *testing.T) {
	token := delegationKeys(t)
	auth, db := accounttest.New(t, mt.Failure(), mt.Failure(), mt.Rows("userSessionStates", bson.M{"_id": "u"}))
	owner, err := Owner(http.NotFoundHandler(), auth)
	if err != nil {
		t.Fatal(err)
	}
	r := exchangeRequest(token, "/auth/me")
	r.Header.Set("X-App-Session-Kind", "demo")
	accountStatus(t, owner, r, 401)
	r.Header.Set("X-Demo-User-Id", "member")
	accountStatus(t, owner, r, 503)
	member := &service.Principal{AuthenticatedActor: api.AuthenticatedActor{UserID: "u", Authorities: []string{"U"}}}
	r = service.WithDelegatedActor(r, member)
	accountStatus(t, owner, r, 401)
	member.User = bson.M{"userId": "u"}
	member.UserID = ""
	accountStatus(t, owner, r, 401)
	member.UserID = "u"
	auth.Workspace = func(_ context.Context, a service.Accounts, p *service.Principal, r *http.Request) int {
		if !a.Demo || p.UserID != "u" || r.Method != "GET" || r.RemoteAddr != "::1" {
			t.Error("wrong workspace context")
		}
		return 403
	}
	accountStatus(t, owner, r, 403)
	auth.Workspace = func(context.Context, service.Accounts, *service.Principal, *http.Request) int { return 0 }
	if w := accountStatus(t, owner, r, 200); !strings.Contains(w.Body.String(), `"actor"`) {
		t.Fatal("missing actor")
	}
	auth.Workspace = nil
	member.Authorities = nil
	accountStatus(t, owner, r, 503)
	r = exchangeRequest(token, "/media/private")
	accountStatus(t, owner, r, 401)
	r.AddCookie(&http.Cookie{Name: api.MediaCookie, Value: "demo." + base64.RawURLEncoding.EncodeToString([]byte("u")) + "." + strings.Repeat("a", 64)})
	accountStatus(t, owner, r, 503)
	w := accountStatus(t, owner, r, 200)
	var result access.Result
	if json.Unmarshal(w.Body.Bytes(), &result) != nil || result.Mode != support.Demo || result.MediaUserID == nil || *result.MediaUserID != "u" || result.Actor != nil || len(db.Commands) != 4 {
		t.Fatal("expected only a demo media viewer")
	}
}

func TestAuthorizationConsumerRequiresMatchingModeAndProof(t *testing.T) {
	delegationKeys(t)
	issuer, err := NewIssuer()
	if err != nil {
		t.Fatal(err)
	}
	rt := testhttp.Handler(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		switch r.URL.Path {
		case devicePath, "/personal":
			actor := &service.Principal{AuthenticatedActor: api.AuthenticatedActor{UserID: "u", Email: "u@example.org", Authorities: []string{"U", "O"}}, User: bson.M{"workspaceGroupId": "team", "accountUserId": "parent"}}
			if r.URL.Path == "/personal" {
				actor.User = nil
			}
			proof, err := issuer.issue(actor, support.Real, Operation{Audience: access.Audience("chat"), Method: r.Header.Get(access.MethodHeader), Path: r.URL.RequestURI()}, []byte(r.Header.Get(access.NonceHeader)))
			if err != nil {
				t.Error(err)
				w.WriteHeader(500)
				return
			}
			json.NewEncoder(w).Encode(access.Result{Mode: support.Real, Actor: &proof})
		case "/unauthorized":
			w.WriteHeader(401)
		case "/denied":
			w.WriteHeader(403)
		case "/unavailable":
			w.WriteHeader(500)
		case "/forged":
			json.NewEncoder(w).Encode(access.Result{Mode: support.Real, Actor: new("invalid")})
		case "/media/private":
			var uid *string
			if r.URL.Query().Has("authorized") {
				uid = new("viewer")
			}
			json.NewEncoder(w).Encode(access.Result{Mode: support.Real, MediaUserID: uid})
		default:
			json.NewEncoder(w).Encode(access.Result{Mode: support.Real})
		}
	}))

	next := http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path == "/personal" {
			p, err := (service.Accounts{}).Identify(r)
			if err != nil || p == nil || p.User["accountUserId"] != nil || p.User["workspaceGroupId"] != nil || r.Context().Value(deviceKey{}) != nil {
				t.Fatal("unexpected delegated fields", err)
			}
		}
		if r.URL.Path == devicePath {
			p, err := (service.Accounts{}).Identify(r)
			proof, ok := r.Context().Value(deviceKey{}).(parentProof)
			if err != nil || p == nil || !p.Operator || p.User["accountUserId"] != "parent" || p.User["workspaceGroupId"] != "team" || !ok || proof.path != r.URL.RequestURI() {
				t.Error("delegated account and workspace missing", err)
			}
		}
		if r.URL.Path == "/media/private" {
			if user, err := media.AuthenticateMedia(r, false, nil); err != nil || user != "viewer" {
				t.Error(user, err)
			}
		}
		w.WriteHeader(204)
	})
	t.Setenv("MYSCOUTEE_DELEGATION_URL", "https://accounts.test")
	consumer, err := Consumer(t.Context(), "chat", next)
	if err != nil {
		t.Fatal(err)
	}
	accountStatus(t, consumer, httptest.NewRequest("GET", "/_internal/v1/probe", nil), 204)
	client := accountClient(t, "https://accounts.test", strings.Repeat("x", 43))
	consumer = consumerHandler("chat", next, client.WithTransport(rt), &issuer.Verifier)
	for path, status := range map[string]int{"/personal": 204,
		"/" + strings.Repeat("x", 4096): 503,
		devicePath + "?scope=one":       204, "/unauthorized": 401, "/denied": 403, "/unavailable": 503, "/forged": 503, "/auth/me": 401,
		"/privacy/active?sessionKind=demo": 403, "/media/private": 401, "/media/private?authorized": 204,
		"/payment/webhooks/stripe": 204, "/landing/articles": 204,
	} {
		accountStatus(t, consumer, httptest.NewRequest("GET", path, nil), status)
	}
	consumer = consumerHandler("chat", next, client.WithTransport(testhttp.Transport(func(*http.Request) (*http.Response, error) { return nil, context.Canceled })), &issuer.Verifier)
	accountStatus(t, consumer, httptest.NewRequest("GET", "/privacy/active", nil), 503)
}
