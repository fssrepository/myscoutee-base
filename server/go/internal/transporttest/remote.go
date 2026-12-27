// Package transporttest serves authenticated internal endpoints on loopback.
package transporttest

import (
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	"github.com/fssrepository/myscoutee-base/server/go/common/transport"
)

// Remote connects a local owner to the same authenticated client used by callers.
func Remote(t testing.TB, owner http.Handler) transport.Remote {
	t.Helper()
	token := strings.Repeat("x", 43)
	handler, err := transport.Internal(map[string]string{"reader": token}, "owner", owner)
	if err != nil {
		t.Fatal(err)
	}
	server := httptest.NewServer(handler)
	t.Cleanup(server.Close)
	client, err := transport.NewClient(server.URL, token, true, time.Second, 5*time.Second)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(client.Close)
	return client.For(true)
}
