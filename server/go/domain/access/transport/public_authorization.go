package transport

import (
	"context"
	"net"
	"net/http"
	"regexp"
	"strings"

	support "github.com/fssrepository/myscoutee-base/server/go/common/transport"
	"github.com/fssrepository/myscoutee-base/server/go/common/util"
)

const (
	ClientHeader = "X-MyScoutee-Authorization-Client"
	TokenHeader  = "X-MyScoutee-Authorization-Token"
	NonceHeader  = "X-MyScoutee-Authorization-Nonce"
	MethodHeader = "X-MyScoutee-Authorization-Method"
	PeerHeader   = "X-MyScoutee-Authorization-Peer"
)

var serviceName = regexp.MustCompile(`^[a-z][a-z0-9-]{0,63}$`)

func Audience(service string) string { return "assembly:public:" + service }

type Result struct {
	Mode        support.Mode `json:"mode"`
	Actor       *string      `json:"actor"`
	MediaUserID *string      `json:"mediaUserId"`
}

func (Result) String() string { return "Authorization[redacted]" }
func Authorize(ctx context.Context, client *support.Client, service, nonce string, source *http.Request) (Result, error) {
	target := source.URL.RequestURI()
	if !serviceName.MatchString(service) || util.Length(target) > 4096 || !strings.HasPrefix(target, "/") || strings.HasPrefix(target, "//") || strings.IndexFunc(target, func(c rune) bool { return c < 32 || c == 127 || c == '#' || c == '\\' }) >= 0 {
		return Result{}, support.ErrInvalid
	}
	h := http.Header{}
	size := 0
	for _, name := range []string{"Authorization", "X-Authorization-Firebase", "X-Authorization-Link", "X-Demo-User-Id", "X-App-Session-Kind", "X-App-Session-Id", "Cookie", "User-Agent", "Origin", "X-Forwarded-For", "X-Forwarded-Proto", "X-Forwarded-Host"} {
		for _, v := range source.Header.Values(name) {
			size += len(name) + util.Length(v)
			if size > 32768 {
				return Result{}, support.ErrInvalid
			}
			h.Add(name, v)
		}
	}
	peer, _, err := net.SplitHostPort(source.RemoteAddr)
	if err != nil {
		peer = source.RemoteAddr
	}
	h.Set(ClientHeader, service)
	h.Set(NonceHeader, nonce)
	h.Set(MethodHeader, source.Method)
	h.Set(PeerHeader, peer)
	var result Result
	if err := client.Authorize(ctx, target, h, &result); err != nil {
		return Result{}, err
	}
	if !result.Mode.Valid() || result.Actor != nil && (result.MediaUserID != nil || util.Length(*result.Actor) > 8192) || result.MediaUserID != nil && (strings.TrimSpace(*result.MediaUserID) == "" || util.Length(*result.MediaUserID) > 512) {
		return Result{}, support.ErrInvalid
	}
	return result, nil
}
