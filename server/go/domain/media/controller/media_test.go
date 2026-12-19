package controller

import (
	"net/http"
	"net/http/httptest"
	"testing"

	"github.com/fssrepository/myscoutee-base/server/go/common/bootstrap"
)

func TestPrivateMediaBoundary(t *testing.T) {
	r := httptest.NewRequest("GET", "/media/public?key=private/images/u/f/a%20b.webp", nil)
	w := httptest.NewRecorder()
	(Media{}).public(w, r)
	if w.Code != 307 || w.Header().Get("Location") != "/api/media/private?key=private/images/u/f/a%20b.webp" || w.Header().Get("Cache-Control") != "no-store" || w.Body.Len() != 0 {
		t.Fatal("private file reached the public handler")
	}
	r = httptest.NewRequest("GET", "/media/private?sessionKind=demo", nil)
	r.Header.Set("Authorization", "Bearer mca_test")
	if bootstrap.ResolveDemo(r, true) {
		t.Fatal("request overrides the cookie mode")
	}
	r.AddCookie(&http.Cookie{Name: "myscoutee_media_session", Value: "demo.example"})
	if !bootstrap.ResolveDemo(r, false) {
		t.Fatal("demo cookie routed to the real database")
	}
}
