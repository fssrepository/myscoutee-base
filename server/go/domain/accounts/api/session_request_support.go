package api

import (
	"net/http"
	"strings"
)

const SessionHeader = "X-App-Session-Id"
const MediaCookie = "myscoutee_media_session"

func IsLoginRequest(r *http.Request) bool {
	return r != nil && (r.URL.Path == "/auth/session/login" || r.URL.Path == "/api/auth/session/login")
}

func IsSocket(path string) bool {
	return strings.HasSuffix(path, "/activities/chats/ws") || strings.HasSuffix(path, "/admin/notifications/ws")
}

func BearerToken(r *http.Request) string {
	if r == nil {
		return ""
	}
	if s := r.Header.Get("Authorization"); len(s) >= 7 && strings.EqualFold(s[:7], "Bearer ") {
		return strings.TrimSpace(s[7:])
	}
	if IsSocket(r.URL.Path) {
		return r.URL.Query().Get("token")
	}
	return ""
}
