package transport

import (
	"net/http/httptest"
	"testing"
)

func TestLandingPublicEntry(t *testing.T) {
	for path, want := range map[string]bool{"/landing/pages/hu/work": true, "/landing/pages/en/dating/articles/a": true, "/landing/sitemap.xml": true, "/landing/robots.txt": true, "/landing/pages/en/dating/admin/a": false, "/landing/pages/en/dating/articles/a/edit": false, "/landing/admin": false} {
		if publicEntry(httptest.NewRequest("GET", path, nil)) != want || publicEntry(httptest.NewRequest("HEAD", path, nil)) != want || publicEntry(httptest.NewRequest("POST", path, nil)) {
			t.Fatal(path)
		}
	}
}
