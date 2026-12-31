package service

import (
	"context"
	"errors"
	"io"
	"net"
	"net/http"
	"net/netip"
	"path"
	"strings"
	"time"

	"github.com/fssrepository/myscoutee-base/server/go/domain/media/api"
)

const imageLimit = 5 * 1024 * 1024
const acceptImage = "image/avif,image/webp,image/png,image/jpeg,image/gif,image/*;q=0.8,*/*;q=0.1"

func imageDial(ctx context.Context, network, addr string) (net.Conn, error) {
	dialer := net.Dialer{Timeout: 5 * time.Second}
	return dialImageHost(ctx, network, addr, net.DefaultResolver.LookupNetIP, dialer.DialContext)
}

func dialImageHost(ctx context.Context, network, addr string, lookup func(context.Context, string, string) ([]netip.Addr, error), dial func(context.Context, string, string) (net.Conn, error)) (net.Conn, error) {
	host, port, err := net.SplitHostPort(addr)
	if err != nil {
		return nil, err
	}
	ips, err := lookup(ctx, "ip", host)
	if err != nil {
		return nil, err
	}
	if len(ips) == 0 {
		return nil, errors.New("unknown media host")
	}
	for _, ip := range ips {
		ip = ip.Unmap()
		if !ip.IsGlobalUnicast() || ip.IsPrivate() || ip.Is4() && ip.As4()[0] == 0 || ip.Zone() != "" {
			return nil, errors.New("blocked media host")
		}
	}
	for _, ip := range ips {
		var conn net.Conn
		conn, err = dial(ctx, network, net.JoinHostPort(ip.String(), port))
		if err == nil {
			return conn, nil
		}
	}
	return nil, err
}

var imageHTTP = &http.Client{Transport: &http.Transport{DialContext: imageDial, DisableCompression: true, IdleConnTimeout: 90 * time.Second}, Timeout: 8 * time.Second, CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse }}

func (s Storage) ImportImageSet(ctx context.Context, owner, entity, raw string) (*api.StoredImageSet, error) {
	if s.Store == nil {
		return nil, nil
	}
	raw = strings.TrimSpace(raw)
	for hop := 0; hop <= 3; hop++ {
		req, err := http.NewRequestWithContext(ctx, "GET", raw, nil)
		if err != nil {
			return nil, nil
		}
		u := req.URL
		host := strings.ToLower(u.Hostname())
		if host == "" || host == "localhost" || strings.HasSuffix(host, ".localhost") || u.User != nil || u.Scheme != "http" && u.Scheme != "https" {
			return nil, nil
		}
		req.Header.Set("Accept", acceptImage)
		res, err := imageHTTP.Do(req)
		if err != nil {
			return nil, err
		}
		if res.StatusCode >= 300 && res.StatusCode < 400 {
			res.Body.Close()
			u, err = res.Location()
			if err != nil {
				return nil, nil
			}
			raw = u.String()
			continue
		}
		defer res.Body.Close()
		if res.StatusCode < 200 || res.StatusCode >= 300 || res.ContentLength > imageLimit {
			return nil, nil
		}
		data, err := io.ReadAll(io.LimitReader(res.Body, imageLimit+1))
		if err != nil {
			return nil, err
		}
		if len(data) == 0 || len(data) > imageLimit {
			return nil, nil
		}
		mime := mimeType(res.Header.Get("Content-Type"))
		if !isImage(mime) {
			mime = map[string]string{".jpg": "image/jpeg", ".jpeg": "image/jpeg", ".png": "image/png", ".webp": "image/webp", ".gif": "image/gif"}[strings.ToLower(path.Ext(u.Path))]
		}
		name := api.StorageSegment(u.Path[strings.LastIndexByte(u.Path, '/')+1:])
		if !strings.Contains(name, ".") {
			name = "source-image" + extension("", mime)
		}
		return s.StoreImageSet(ctx, owner, entity, Upload{name, mime, data}, false)
	}
	return nil, nil
}
