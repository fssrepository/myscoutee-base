// Package transporttest serves authenticated internal endpoints in memory.
package transporttest

import (
	"net/http"

	"strings"
	"testing"
	"time"

	"github.com/fssrepository/myscoutee-base/server/go/common/transport"
	"github.com/fssrepository/myscoutee-base/server/go/internal/testhttp"
	"github.com/fssrepository/myscoutee-base/server/go/internal/testutil"
)

// Remote connects a local owner to the same authenticated client used by callers.
func Remote(t testing.TB, owner http.Handler) transport.Remote {
	t.Helper()
	token := strings.Repeat("x", 43)
	handler, err := transport.Internal(map[string]string{"reader": token}, "owner", owner)
	testutil.Require(t, err)
	client, err := transport.NewClient("https://owner.test", token, false, time.Second, 5*time.Second)
	testutil.Require(t, err)
	client = client.WithTransport(testhttp.Handler(handler))
	t.Cleanup(client.Close)
	return client.For(true)
}
