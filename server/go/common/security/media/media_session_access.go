package media

import (
	"context"
	"crypto/rand"
	"crypto/sha256"
	"crypto/subtle"
	"encoding/base64"
	"encoding/hex"
	"net/http"
	"strings"
	"unicode/utf8"

	"github.com/fssrepository/myscoutee-base/server/go/domain/accounts/api"
)

func cookie(r *http.Request) string {
	c, err := r.Cookie(api.MediaCookie)
	if err != nil {
		return ""
	}
	return c.Value
}

func mediaHash(s string) string {
	digest := sha256.Sum256([]byte(s))
	return hex.EncodeToString(digest[:])
}

type viewerKey struct{}
type verifiedViewer struct {
	user string
	demo bool
}

// WithViewer carries the identity owner's result only for the current request.
func WithViewer(r *http.Request, user string, demo bool) *http.Request {
	return r.WithContext(context.WithValue(r.Context(), viewerKey{}, verifiedViewer{user, demo}))
}

func AuthenticateMedia(r *http.Request, demo bool, sessions api.MediaSessions) (string, error) {
	if viewer, ok := r.Context().Value(viewerKey{}).(verifiedViewer); ok {
		if viewer.demo != demo {
			return "", nil
		}
		return viewer.user, nil
	}
	value := cookie(r)
	credential, isDemo := strings.CutPrefix(value, "demo.")
	user, token, ok := strings.Cut(credential, ".")
	if isDemo != demo || !ok || len(value) > 512 || user == "" || len(token) != 64 || strings.ToLower(token) != token {
		return "", nil
	}
	if _, err := hex.DecodeString(token); err != nil {
		return "", nil
	}
	decoded, err := base64.RawURLEncoding.DecodeString(strings.TrimRight(user, "="))
	if err != nil || !utf8.Valid(decoded) {
		return "", nil
	}
	return sessions.AuthenticateMediaToken(r.Context(), string(decoded), mediaHash(value))
}

func IssueForProfileRead(w http.ResponseWriter, r *http.Request, demo bool, actor *api.AuthenticatedActor, sessions api.MediaSessions) error {
	id := r.Header.Get(api.SessionHeader)
	if r.Method != "GET" || !strings.HasSuffix(r.URL.Path, "/auth/me") || actor == nil || (!demo && !actor.AccountCredential) || strings.TrimSpace(id) == "" {
		return nil
	}
	active, err := sessions.MediaToken(r.Context(), actor.UserID, id)
	if err != nil || active == nil {
		return err
	}
	current := cookie(r)
	if current != "" && demo == strings.HasPrefix(current, "demo.") && subtle.ConstantTimeCompare([]byte(active.Hash), []byte(mediaHash(current))) == 1 {
		return nil
	}
	var buf [32]byte
	rand.Read(buf[:])
	value := base64.RawURLEncoding.EncodeToString([]byte(actor.UserID)) + "." + hex.EncodeToString(buf[:])
	if demo {
		value = "demo." + value
	}
	ok, err := sessions.ReplaceMediaToken(r.Context(), actor.UserID, id, mediaHash(value))
	if err != nil || !ok {
		return err
	}
	http.SetCookie(w, &http.Cookie{Name: api.MediaCookie, Value: value, Path: "/", Secure: r.TLS != nil, HttpOnly: true, SameSite: http.SameSiteStrictMode})
	return nil
}
