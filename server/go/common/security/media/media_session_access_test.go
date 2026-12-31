package media

import (
	"context"
	"errors"
	"net/http"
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

func TestInvalidMediaCredentialsNeverReachSessions(t *testing.T) {
	if got, err := AuthenticateMedia(WithViewer(httptest.NewRequest("GET", "/", nil), "viewer", false), false, nil); err != nil || got != "viewer" {
		t.Fatal(got, err)
	}
	token := strings.Repeat("a", 64)
	for _, value := range []string{"", strings.Repeat("a", 513) + "." + token, "." + token, "dQ.short", "dQ." + strings.ToUpper(token), "dQ." + strings.Repeat("g", 64), "!." + token, "_w." + token} {
		r := httptest.NewRequest("GET", "/", nil)
		r.AddCookie(&http.Cookie{Name: api.MediaCookie, Value: value})
		if user, err := AuthenticateMedia(r, false, nil); err != nil || user != "" {
			t.Fatal(value, user, err)
		}
	}
	if user, err := AuthenticateMedia(WithViewer(httptest.NewRequest("GET", "/", nil), "viewer", true), false, nil); user != "" || err != nil {
		t.Fatal(user, err)
	}
}

type sessionFailure struct {
	api.MediaSessions
	active      *api.MediaToken
	read, write error
}

func (s sessionFailure) MediaToken(context.Context, string, string) (*api.MediaToken, error) {
	return s.active, s.read
}
func (s sessionFailure) ReplaceMediaToken(context.Context, string, string, string) (bool, error) {
	return false, s.write
}

func TestProfileReadCookiePreconditionsAndRotation(t *testing.T) {
	actor := &api.AuthenticatedActor{UserID: "user", AccountCredential: true}
	for _, tc := range []struct {
		method, path, id string
		actor            *api.AuthenticatedActor
	}{
		{"POST", "/auth/me", "id", actor}, {"GET", "/other", "id", actor}, {"GET", "/auth/me", "id", nil}, {"GET", "/auth/me", "id", &api.AuthenticatedActor{}}, {"GET", "/auth/me", " ", actor},
	} {
		r := httptest.NewRequest(tc.method, tc.path, nil)
		r.Header.Set(api.SessionHeader, tc.id)
		if err := IssueForProfileRead(httptest.NewRecorder(), r, false, tc.actor, nil); err != nil {
			t.Fatal(err)
		}
	}
	failure := errors.New("offline")
	r := httptest.NewRequest("GET", "/auth/me", nil)
	r.Header.Set(api.SessionHeader, "id")
	for _, s := range []sessionFailure{{}, {read: failure}, {active: &api.MediaToken{}}, {active: &api.MediaToken{}, write: failure}} {
		w := httptest.NewRecorder()
		if err := IssueForProfileRead(w, r, false, actor, s); (err != nil) != (s.read != nil || s.write != nil) || len(w.Result().Cookies()) != 0 {
			t.Fatal(err, w.Header())
		}
	}
	for _, previous := range []string{"demo.old", "old"} {
		r := r.Clone(t.Context())
		r.AddCookie(&http.Cookie{Name: api.MediaCookie, Value: previous})
		w := httptest.NewRecorder()
		if err := IssueForProfileRead(w, r, false, actor, new(sessions)); err != nil || len(w.Result().Cookies()) != 1 || strings.HasPrefix(w.Result().Cookies()[0].Value, "demo.") {
			t.Fatal(err)
		}
	}
}
