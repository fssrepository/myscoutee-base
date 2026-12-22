package service

import (
	"errors"
	"net/http"
	"net/http/httptest"
	"testing"

	"github.com/fssrepository/myscoutee-base/server/go/domain/accounts/api"
)

func TestDemoRejectsMixedOrMissingIdentity(t *testing.T) {
	accounts := Accounts{Sessions: Sessions{Demo: true}}
	for _, tc := range []struct {
		name, path, user, authorization string
	}{
		{"missing actor", "/auth/me", "", ""},
		{"socket identity on ordinary request", "/activities/chats?userId=alice&sessionId=one", "", ""},
		{"app token with demo actor", "/auth/me", "alice", "Bearer app-token"},
		{"empty bearer with demo actor", "/auth/me", "alice", "bEaReR "},
		{"chat socket with app token", "/activities/chats/ws?userId=alice&token=app-token", "", ""},
		{"admin socket with empty token", "/admin/notifications/ws?userId=alice&token=", "", ""},
	} {
		t.Run(tc.name, func(t *testing.T) {
			r := httptest.NewRequest(http.MethodGet, tc.path, nil)
			r.Header.Set("X-Demo-User-Id", tc.user)
			r.Header.Set("Authorization", tc.authorization)
			p, err := accounts.Identify(r)
			if p != nil || !errors.Is(err, ErrInactive) {
				t.Fatalf("identified = %t, error = %v, want inactive session", p != nil, err)
			}
		})
	}
}

func TestDelegatedActorCannotBeReplacedByRequestHeaders(t *testing.T) {
	actor := &Principal{AuthenticatedActor: api.AuthenticatedActor{UserID: "alice"}, SessionID: "verified"}
	r := httptest.NewRequest(http.MethodGet, "/activities/chats/ws?userId=bob&sessionId=other", nil)
	r.Header.Set("X-Demo-User-Id", "bob")
	r.Header.Set(api.SessionHeader, "other")
	r.Header.Set("Authorization", "Bearer unrelated")
	p, err := (Accounts{}).Identify(WithDelegatedActor(r, actor))
	if err != nil || p != actor || p.UserID != "alice" || p.SessionID != "verified" {
		t.Fatalf("verified actor or session changed, error = %v", err)
	}
}
