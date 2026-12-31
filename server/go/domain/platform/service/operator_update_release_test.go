package service

import (
	"crypto/ed25519"
	"crypto/rand"
	"crypto/x509"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/fssrepository/myscoutee-base/server/go/domain/platform/api"
	"github.com/fssrepository/myscoutee-base/server/go/internal/testhttp"
)

func TestReleaseCatalogSelection(t *testing.T) {
	c := DefaultUpdateConfig()
	row := func(tag string) publishedRelease {
		return publishedRelease{Tag: "v" + tag, Assets: []releaseAsset{{Name: "notes.txt"}, {Name: "myscoutee_" + tag + "-go_amd64.deb"}}}
	}
	rows := []publishedRelease{row("1.2.0"), row("1.10.0"), row("1.9.9"), row("2.0.0"), row("3.0.0")}
	rows[3].Prerelease = true
	rows[4].Draft = true
	for _, tc := range []struct {
		exact string
		allow bool
		index int
	}{{"", false, 1}, {"", true, 3}, {"1.9.9", false, 2}} {
		c.IncludePrereleases = tc.allow
		if got, err := c.selectRelease(rows, tc.exact); err != nil || got != &rows[tc.index] {
			t.Fatal(tc, got, err)
		}
	}
	if _, err := c.selectRelease([]publishedRelease{row("test")}, ""); !errors.Is(err, errUnverified) {
		t.Fatal(err)
	}
}

func TestReleaseCatalogRequiresMatchingAsset(t *testing.T) {
	for _, tc := range []struct {
		name   string
		change func(*publishedRelease)
		want   error
	}{
		{"draft", func(r *publishedRelease) { r.Draft = true }, ErrReleaseChanged},
		{"missing metadata", func(r *publishedRelease) { r.Assets = r.Assets[:1] }, ErrReleaseMetadata},
		{"duplicate metadata", func(r *publishedRelease) { r.Assets = append(r.Assets, r.Assets[1]) }, errUnverified},
		{"wrong metadata path", func(r *publishedRelease) { r.Assets[1].URL += "/other" }, errUnverified},
		{"wrong package name", func(r *publishedRelease) { r.Assets[0].Name = "myscoutee_1.6.2-go_arm64.deb" }, errUnverified},
		{"wrong package size", func(r *publishedRelease) { r.Assets[0].Size++ }, errUnverified},
		{"wrong package path", func(r *publishedRelease) { r.Assets[0].URL += ".other" }, errUnverified},
	} {
		t.Run(tc.name, func(t *testing.T) {
			c := releaseCatalogFixture(t, "test package", nil, tc.change)
			if page, err := c.Releases(t.Context(), "1.6.2"); !errors.Is(err, tc.want) || len(page.Items) != 0 {
				t.Fatal(page, err)
			}
			if tc.name == "draft" {
				if page, err := c.Releases(t.Context(), ""); err != nil || page.Items == nil || len(page.Items) != 0 {
					t.Fatal(page, err)
				}
			}
		})
	}
}

func TestReleaseManifestValidation(t *testing.T) {
	for name, change := range map[string]func(*api.UpdateManifest){
		"schema":                 func(m *api.UpdateManifest) { m.ManifestVersion = "unknown" },
		"status":                 func(m *api.UpdateManifest) { m.Status = "REVOKED" },
		"missing backup":         func(m *api.UpdateManifest) { m.BackupRequired = nil },
		"requires backup":        func(m *api.UpdateManifest) { m.BackupRequired = new(true) },
		"missing downtime":       func(m *api.UpdateManifest) { m.ExpectedDowntimeSeconds = nil },
		"negative downtime":      func(m *api.UpdateManifest) { m.ExpectedDowntimeSeconds = new(int64(-1)) },
		"missing size":           func(m *api.UpdateManifest) { m.ArtifactSizeBytes = nil },
		"empty":                  func(m *api.UpdateManifest) { m.ArtifactSizeBytes = new(int64(0)) },
		"oversize":               func(m *api.UpdateManifest) { m.ArtifactSizeBytes = new(int64(1 << 60)) },
		"channel":                func(m *api.UpdateManifest) { m.Channel = "invalid channel" },
		"digest":                 func(m *api.UpdateManifest) { m.ArtifactSha256 = "bad" },
		"release":                func(m *api.UpdateManifest) { m.ReleaseVersion = "invalid" },
		"minimum":                func(m *api.UpdateManifest) { m.MinimumCompatibleVersion = "invalid" },
		"maximum":                func(m *api.UpdateManifest) { m.MaximumCompatibleVersion = "invalid" },
		"inverted range":         func(m *api.UpdateManifest) { m.MinimumCompatibleVersion = "2.0.0" },
		"timestamp":              func(m *api.UpdateManifest) { m.PublishedAt = "yesterday" },
		"url":                    func(m *api.UpdateManifest) { m.ArtifactURL = "%zz" },
		"scheme":                 func(m *api.UpdateManifest) { m.ArtifactURL = "http://example.test/a.deb" },
		"fragment":               func(m *api.UpdateManifest) { m.ArtifactURL += "#fragment" },
		"empty fragment":         func(m *api.UpdateManifest) { m.ArtifactURL += "#" },
		"mismatched signature":   func(m *api.UpdateManifest) { m.Channel = "other" },
		"invalid canonical text": func(m *api.UpdateManifest) { m.ReleaseNotesURL = "notes\nmore" },
		"foreign origin":         func(m *api.UpdateManifest) { m.ArtifactURL = "https://other.example.test/a.deb" },
		"extension":              func(m *api.UpdateManifest) { m.ArtifactURL += ".zip" },
		"key id":                 func(m *api.UpdateManifest) { m.PackageSigningKeyID = "unknown" },
		"package signature":      func(m *api.UpdateManifest) { m.PackageSignature = "invalid" },
	} {
		t.Run(name, func(t *testing.T) {
			c := releaseCatalogFixture(t, "test package", change, nil)
			if page, err := c.Releases(t.Context(), ""); !errors.Is(err, errUnverified) || len(page.Items) != 0 {
				t.Fatal(err, page)
			}
		})
	}
}

func TestReleaseEnvelopeAndKeyErrors(t *testing.T) {
	c := DefaultUpdateConfig()
	c.ReleasePublicKeyPath = t.TempDir()
	for _, raw := range []string{strings.Repeat(" ", (256<<10)+1), "bad", "{}", `{"schemaVersion":"1","manifestBase64":"","signature":""}`, `{"schemaVersion":2,"manifestBase64":"","signature":""}`, `{"schemaVersion":1,"manifestBase64":1,"signature":""}`, `{"schemaVersion":1,"manifestBase64":"%","signature":1}`, `{"schemaVersion":1,"manifestBase64":"%","signature":""}`} {
		if _, err := c.verifyRelease([]byte(raw)); !errors.Is(err, errUnverified) {
			t.Fatal(err)
		}
	}
	const envelope = `{"schemaVersion":1,"manifestBase64":"e30=","signature":"invalid"}`
	if _, err := c.verifyRelease([]byte(envelope)); !errors.Is(err, ErrReleaseKey) {
		t.Fatal(err)
	}
	c.ReleasePublicKeyPath = filepath.Join(c.ReleasePublicKeyPath, "key")
	for size, want := range map[int]error{4097: ErrReleaseKey, 32: errUnverified} {
		if err := os.WriteFile(c.ReleasePublicKeyPath, make([]byte, size), 0600); err != nil {
			t.Fatal(err)
		}
		if _, err := c.verifyRelease([]byte(envelope)); !errors.Is(err, want) {
			t.Fatal(size, err)
		}
	}
	c = releaseFixture(t, "test package")
	if _, err := c.verifyRelease([]byte(envelope)); !errors.Is(err, errUnverified) {
		t.Fatal(err)
	}
}

func TestCatalogRedirectsAndLimits(t *testing.T) {
	c := DefaultUpdateConfig()
	c.ReleaseAPIOrigin = "https://api.example.test/"
	c.ReleaseDownloadOrigin = "https://download.example.test"
	for _, bad := range []string{"%zz", "http://example.test", "https://example.test:0", "https://example.test?x", "https://example.test/path"} {
		if _, err := releaseOrigin(bad); err == nil {
			t.Fatal(bad)
		}
	}
	for _, tc := range []struct {
		path      string
		wantCalls int
		ok        bool
	}{
		{"%zz", 0, false}, {"#fragment", 0, false}, {"ok", 1, true}, {"long", 1, false}, {"missing", 1, false}, {"offline", 1, false}, {"redirect", 2, true}, {"loop", 1, false}, {"other", 1, false}, {"empty", 1, false}, {"chain", 6, false},
	} {
		t.Run(tc.path, func(t *testing.T) {
			calls := 0
			client := &http.Client{CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse }, Transport: testhttp.Transport(func(r *http.Request) (*http.Response, error) {
				calls++
				resp := testhttp.JSON(302, "")
				switch r.URL.Path {
				case "/ok":
					return testhttp.JSON(200, "abc"), nil
				case "/long":
					return testhttp.JSON(200, "abcd"), nil
				case "/missing":
					return testhttp.JSON(404, ""), nil
				case "/offline":
					return nil, errors.New("offline")
				case "/redirect":
					resp.Header.Set("Location", c.ReleaseDownloadOrigin+"/ok")
				case "/loop":
					resp.Header.Set("Location", "/loop")
				case "/other":
					resp.Header.Set("Location", "https://other.example.test/ok")
				case "/chain":
					resp.Header.Set("Location", fmt.Sprintf("/chain?next=%d", calls))
				}
				resp.Request = r
				return resp, nil
			})}
			data, err := c.readCatalog(t.Context(), client, c.ReleaseAPIOrigin+tc.path, 3)
			if calls != tc.wantCalls || tc.ok != (err == nil) || tc.ok && string(data) != "abc" {
				t.Fatal(calls, string(data), err)
			}
		})
	}
}

func TestCatalogSignatureAndPayloadAreBothRequired(t *testing.T) {
	if matchesSigningKey(nil, "") {
		t.Fatal("invalid key accepted")
	}
	pub, key, err := ed25519.GenerateKey(rand.Reader)
	if err != nil {
		t.Fatal(err)
	}
	der, err := x509.MarshalPKIXPublicKey(pub)
	if err != nil {
		t.Fatal(err)
	}
	c := DefaultUpdateConfig()
	c.ReleasePublicKeyPath = filepath.Join(t.TempDir(), "key")
	if err := os.WriteFile(c.ReleasePublicKeyPath, der, 0600); err != nil {
		t.Fatal(err)
	}
	for _, signed := range []string{"{", "different"} {
		sig := ed25519.Sign(key, []byte("myscoutee-update-catalog-v1\n"+signed))
		envelope, err := json.Marshal(map[string]any{"schemaVersion": 1, "manifestBase64": base64.StdEncoding.EncodeToString([]byte("{")), "signature": sig})
		if err != nil {
			t.Fatal(err)
		}
		if item, err := c.verifyRelease(envelope); item != nil || err != errUnverified {
			t.Fatal(item, err)
		}
	}
}

func TestReleaseListingAndMetadataErrors(t *testing.T) {
	c := DefaultUpdateConfig()
	for _, body := range []string{"", "{", "null", `[{"tag_name":"vbad","assets":[{"name":"bad.deb"}]}]`, `[{"tag_name":"v1.6.2","assets":[{"name":"myscoutee_1.6.2-go_amd64.deb"},{"name":"myscoutee-update-go.json","browser_download_url":"https://github.com/fssrepository/myscoutee/releases/download/v1.6.2/myscoutee-update-go.json"}]}]`} {
		calls := 0
		c.transport = testhttp.Transport(func(r *http.Request) (*http.Response, error) {
			calls++
			if body == "" || calls > 1 {
				return testhttp.JSON(503, ""), nil
			}
			return testhttp.JSON(200, body), nil
		})
		if _, err := c.Releases(t.Context(), ""); err != errUnverified || strings.Contains(body, catalogAsset) && calls != 2 {
			t.Fatal(body, calls, err)
		}
	}
	client := &http.Client{Transport: testhttp.Transport(func(*http.Request) (*http.Response, error) { return testhttp.JSON(200, "abc"), nil })}
	if _, err := c.readCatalog(t.Context(), client, "http://github.com/unsafe", 3); err != errUnverified {
		t.Fatal(err)
	}
	if b, err := c.readCatalog(t.Context(), client, "https://objects.githubusercontent.com/asset", 3); err != nil || string(b) != "abc" {
		t.Fatal(err)
	}
}

func TestCatalogRejectsSignedPackageFromDifferentReleaseOrVariant(t *testing.T) {
	for _, name := range []string{"myscoutee_1.6.2-rust_amd64.deb", "myscoutee_1.6.2-go_amd64.deb"} {
		c := releaseCatalogFixture(t, "test package", func(m *api.UpdateManifest) {
			m.ArtifactURL = m.ArtifactURL[:strings.LastIndex(m.ArtifactURL, "/")+1] + name
		}, func(row *publishedRelease) {
			row.Assets[0].Name = name
			if strings.Contains(name, "rust") {
				row.Assets = append(row.Assets, releaseAsset{Name: "myscoutee_1.6.2-go_amd64.deb"})
			} else {
				row.Tag = "v1.6.3"
				row.Assets[0].Name = "myscoutee_1.6.3-go_amd64.deb"
				row.Assets[1].URL = strings.Replace(row.Assets[1].URL, "1.6.2", "1.6.3", 1)
			}
		})
		if page, err := c.Releases(t.Context(), ""); err != errUnverified || len(page.Items) != 0 {
			t.Fatal(name, page, err)
		}
	}
}
