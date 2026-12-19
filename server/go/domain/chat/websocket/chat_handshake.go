package websocket

import (
	"net/http"
	"net/url"
	"strings"

	"github.com/fssrepository/myscoutee-base/server/go/common/util"
)

func Handshake(r *http.Request) (map[string]string, bool) {
	q, err := url.ParseQuery(strings.ReplaceAll(r.URL.RawQuery, "+", "%2B"))
	if err != nil {
		return nil, false
	}
	attrs := map[string]string{}
	if s := util.FirstNonBlank(q.Get("sessionKind"), r.Header.Get("X-App-Session-Kind")); s != "" {
		attrs["sessionKind"] = s
	}
	if id := strings.TrimSpace(q.Get("userId")); id != "" {
		attrs["userId"] = id
	}
	if !strings.HasSuffix(r.URL.Path, "/admin/notifications/ws") {
		id := strings.TrimSpace(q.Get("chatId"))
		if id == "" {
			return nil, false
		}
		attrs["chatId"] = id
	}
	return attrs, true
}
