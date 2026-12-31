package service

import (
	"crypto/ed25519"
	"crypto/rand"
	"crypto/x509"
	"encoding/pem"
	"errors"
	"fmt"
	"io"
	"math/big"
	"net/http"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"testing/iotest"

	"github.com/fssrepository/myscoutee-base/server/go/internal/testhttp"
)

func TestReleaseTrustRoots(t *testing.T) {
	pub, key, err := ed25519.GenerateKey(rand.Reader)
	if err != nil {
		t.Fatal(err)
	}
	cert := &x509.Certificate{SerialNumber: big.NewInt(1), IsCA: true, BasicConstraintsValid: true}
	der, err := x509.CreateCertificate(rand.Reader, cert, cert, pub, key)
	if err != nil {
		t.Fatal(err)
	}
	c := DefaultUpdateConfig()
	c.TLSCA = filepath.Join(t.TempDir(), "ca")
	for _, data := range [][]byte{nil, der, pem.EncodeToMemory(&pem.Block{Type: "CERTIFICATE", Bytes: der})} {
		if err := os.WriteFile(c.TLSCA, data, 0600); err != nil {
			t.Fatal(err)
		}
		client, err := c.Client()
		if data == nil {
			if err == nil {
				t.Fatal("empty CA accepted")
			}
			continue
		}
		if err != nil {
			t.Fatal(err)
		}
		if roots := client.Transport.(*http.Transport).TLSClientConfig.RootCAs; len(roots.Subjects()) != 1 {
			t.Fatal("unexpected trust roots")
		}
	}
}

func TestDownloadResponses(t *testing.T) {
	if validHTTPS(nil) {
		t.Fatal("missing URL accepted")
	}
	if _, err := updateGET(t.Context(), nil, "%zz", ""); err == nil {
		t.Fatal("invalid request accepted")
	}
	for _, tc := range []struct {
		name  string
		calls int
		want  string
	}{
		{"loop", 1, "redirect loop"}, {"chain", 6, "too many"}, {"fragment", 1, "invalid update redirect"},
		{"insecure", 1, "invalid update redirect"}, {"missing", 1, "invalid update redirect"},
		{"offline", 1, "offline"}, {"notfound", 1, "unexpected update response"}, {"length", 1, "unexpected update response"},
		{"existing", 1, "file exists"}, {"ok", 1, ""},
	} {
		t.Run(tc.name, func(t *testing.T) {
			c := DefaultUpdateConfig()
			calls := 0
			c.transport = testhttp.Transport(func(r *http.Request) (*http.Response, error) {
				calls++
				res := testhttp.JSON(302, "")
				res.Request = r
				switch tc.name {
				case "loop":
					res.Header.Set("Location", "/a.deb")
				case "chain":
					res.Header.Set("Location", fmt.Sprintf("/%d", calls))
				case "insecure":
					res.Header.Set("Location", "http://example.test/a")
				case "fragment":
					res.Header.Set("Location", "/b#")
				case "missing":
				case "offline":
					return nil, errors.New("offline")
				case "notfound":
					res.StatusCode = 404
				case "length":
					res.StatusCode = 200
					res.ContentLength = 2
				default:
					res = testhttp.JSON(200, "abc")
					res.ContentLength = 3
				}
				return res, nil
			})
			target := filepath.Join(t.TempDir(), "package")
			if tc.name == "existing" {
				if err := os.WriteFile(target, []byte("original"), 0600); err != nil {
					t.Fatal(err)
				}
			}
			err := c.Download(t.Context(), "https://example.test/a.deb", target, 3, nil)
			if calls != tc.calls || tc.want == "" && err != nil || tc.want != "" && (err == nil || !strings.Contains(err.Error(), tc.want)) {
				t.Fatal(calls, err)
			}
			data, err := os.ReadFile(target)
			switch tc.name {
			case "existing":
				if string(data) != "original" {
					t.Fatal("overwritten")
				}
			case "ok":
				if string(data) != "abc" {
					t.Fatal(string(data), err)
				}
			default:
				if !os.IsNotExist(err) {
					t.Fatal("unexpected file", err)
				}
			}
		})
	}
}

func TestArtifactCopyStopsOnIOErrors(t *testing.T) {
	if err := copyArtifact(io.Discard, iotest.ErrReader(io.ErrUnexpectedEOF), 1, nil); err != io.ErrUnexpectedEOF {
		t.Fatal(err)
	}
	f, err := os.CreateTemp(t.TempDir(), "partial")
	if err != nil {
		t.Fatal(err)
	}
	if err = f.Close(); err != nil {
		t.Fatal(err)
	}
	if err := copyArtifact(f, strings.NewReader("a"), 1, func(int64) { t.Fatal("reported progress for a failed write") }); !errors.Is(err, os.ErrClosed) {
		t.Fatal(err)
	}
}
