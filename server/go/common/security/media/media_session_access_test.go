package media

import (
	"context"
	"net/http/httptest"
	"strings"
	"testing"

	"github.com/fssrepository/myscoutee-base/server/go/domain/accounts/api"
)

type sessions struct{ hash string }

func (s *sessions) MediaToken(context.Context, string, string) (*api.MediaToken, error) {
	return &api.MediaToken{Hash: s.hash}, nil
}

func (s *sessions) ReplaceMediaToken(_ context.Context, _, _, hash string) (bool, error) {
	s.hash = hash
	return true, nil
}

func (s *sessions) AuthenticateMediaToken(_ context.Context, user, hash string) (string, error) {
	if hash != "" && hash == s.hash {
		return user, nil
	}
	return "", nil
}

func TestMediaCookieBoundToModeAndActiveSession(t *testing.T) {
	actor := &api.AuthenticatedActor{UserID: "Ági"}
	sessions := new(sessions)
	r := httptest.NewRequest("GET", "https://host/api/auth/me", nil)
	r.Header.Set(api.SessionHeader, "one")
	w := httptest.NewRecorder()
	if err := IssueForProfileRead(w, r, true, actor, sessions); err != nil {
		t.Fatal(err)
	}
	cookies := w.Result().Cookies()
	if len(cookies) != 1 || !cookies[0].HttpOnly || !cookies[0].Secure || !strings.HasPrefix(cookies[0].Value, "demo.") || len(sessions.hash) != 64 {
		t.Fatal("invalid media credential")
	}
	r.AddCookie(cookies[0])
	if got, err := AuthenticateMedia(r, true, sessions); err != nil || got != actor.UserID {
		t.Fatal("active session rejected")
	}
	if got, err := AuthenticateMedia(r, false, sessions); err != nil || got != "" {
		t.Fatal("demo cookie crossed database boundary")
	}
	w = httptest.NewRecorder()
	if err := IssueForProfileRead(w, r, true, actor, sessions); err != nil || len(w.Result().Cookies()) != 0 {
		t.Fatal("active credential rotated")
	}
	sessions.hash = ""
	if got, err := AuthenticateMedia(r, true, sessions); err != nil || got != "" {
		t.Fatal("revoked session accepted")
	}
}
