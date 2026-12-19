package service

import (
	"context"
	"crypto/tls"
	"crypto/x509"
	"errors"
	"io"
	"net"
	"net/http"
	"net/url"
	"os"
	"path"
	"strconv"
	"strings"
	"syscall"
	"time"
)

type UpdateConfig struct {
	SoftwareVersion, PackageName, GitHubRepository, ReleaseAPIOrigin, ReleaseDownloadOrigin, StateDir, ReleasePublicKeyPath, TLSCA string
	Enabled, MonitorEnabled, IncludePrereleases                                                                                    bool
	MaxArtifactBytes, StagingSafetyReserveBytes                                                                                    int64
	ConnectTimeout, DownloadTimeout                                                                                                time.Duration
}

func DefaultUpdateConfig() UpdateConfig {
	return UpdateConfig{SoftwareVersion: "unknown", PackageName: "myscoutee", GitHubRepository: "fssrepository/myscoutee", ReleaseAPIOrigin: "https://api.github.com", ReleaseDownloadOrigin: "https://github.com", StateDir: "/var/lib/myscoutee/update", ReleasePublicKeyPath: "/etc/myscoutee/update/release-public-key.pem", MaxArtifactBytes: 4294967296, StagingSafetyReserveBytes: 536870912, ConnectTimeout: 10 * time.Second, DownloadTimeout: 30 * time.Minute}
}

func (c UpdateConfig) Client() (*http.Client, error) {
	tr := &http.Transport{DialContext: (&net.Dialer{Timeout: c.ConnectTimeout}).DialContext, DisableCompression: true}
	if c.TLSCA != "" {
		f, err := os.OpenFile(c.TLSCA, os.O_RDONLY|syscall.O_NOFOLLOW|syscall.O_NONBLOCK, 0)
		if err != nil {
			return nil, err
		}
		defer f.Close()
		info, err := f.Stat()
		if err != nil || !info.Mode().IsRegular() || info.Size() > 65536 {
			return nil, errors.New("invalid release TLS CA file")
		}
		bytes, err := io.ReadAll(io.LimitReader(f, 65537))
		pool := x509.NewCertPool()
		if err != nil || len(bytes) > 65536 {
			return nil, errors.New("invalid release CA file")
		}
		if !pool.AppendCertsFromPEM(bytes) {
			certs, err := x509.ParseCertificates(bytes)
			if err != nil || len(certs) == 0 {
				return nil, errors.New("invalid release CA")
			}
			for _, cert := range certs {
				pool.AddCert(cert)
			}
		}
		tr.TLSClientConfig = &tls.Config{RootCAs: pool}
	}
	return &http.Client{Transport: tr, Timeout: c.DownloadTimeout, CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse }}, nil
}

func validHTTPS(u *url.URL) bool {
	if u == nil || u.Scheme != "https" || u.Hostname() == "" || u.User != nil || u.Fragment != "" {
		return false
	}
	if port := u.Port(); port != "" {
		_, err := strconv.ParseUint(port, 10, 16)
		return err == nil
	}
	return true
}

func (c UpdateConfig) Download(ctx context.Context, raw, target string, expected int64, progress func(int64)) error {
	u, err := url.Parse(strings.TrimSpace(raw))
	if err != nil || !validHTTPS(u) || strings.Contains(raw, "#") || !strings.HasSuffix(strings.ToLower(u.Path), ".deb") || expected < 1 || expected > c.MaxArtifactBytes {
		return errors.New("invalid signed update URL or size")
	}
	client, err := c.Client()
	if err != nil {
		return err
	}
	defer client.CloseIdleConnections()
	seen := map[string]bool{}
	for redirects := 0; redirects <= 5; redirects++ {
		key := strings.TrimSuffix(strings.ToLower(u.Host), ":443") + path.Clean(u.EscapedPath()) + "?" + u.RawQuery
		if seen[key] {
			return errors.New("update redirect loop")
		}
		seen[key] = true
		req, err := http.NewRequestWithContext(ctx, "GET", u.String(), nil)
		if err != nil {
			return err
		}
		req.Header.Set("Accept", "application/vnd.debian.binary-package, application/octet-stream")
		res, err := client.Do(req)
		if err != nil {
			return err
		}
		switch res.StatusCode {
		case 301, 302, 303, 307, 308:
			res.Body.Close()
			u, err = res.Location()
			if err != nil || !validHTTPS(u) || strings.Contains(res.Header.Get("Location"), "#") {
				return errors.New("invalid update redirect")
			}
			continue
		}
		defer res.Body.Close()
		if res.StatusCode != 200 || res.ContentLength >= 0 && res.ContentLength != expected {
			return errors.New("unexpected update response")
		}
		f, err := os.OpenFile(target, os.O_CREATE|os.O_EXCL|os.O_WRONLY, 0600)
		if err != nil {
			return err
		}
		defer f.Close()
		buf := make([]byte, 64*1024)
		var written int64
		for {
			n, e := res.Body.Read(buf)
			if n > 0 {
				written += int64(n)
				if written > expected {
					return errors.New("update exceeds signed size")
				}
				if _, err := f.Write(buf[:n]); err != nil {
					return err
				}
				if progress != nil {
					progress(written)
				}
			}
			if e == io.EOF {
				break
			}
			if e != nil {
				return e
			}
		}
		if written != expected {
			return errors.New("incomplete update")
		}
		return f.Sync()
	}
	return errors.New("too many update redirects")
}
