package service

import (
	"context"
	"errors"
	"io"
	"net/http"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"testing"

	"github.com/fssrepository/myscoutee-base/server/go/domain/media/api"
	"github.com/fssrepository/myscoutee-base/server/go/internal/testhttp"
)

type memoryStore struct {
	data           map[string]*api.StoredMediaObject
	failSuffix     string
	deleted, batch []string
	failures       []DeleteFailure
	batchErr       error
}

func (s *memoryStore) Put(_ context.Context, key, mime string, data []byte) error {
	if s.failSuffix != "" && strings.HasSuffix(key, s.failSuffix) {
		return errors.New("write failed")
	}
	if s.data == nil {
		s.data = map[string]*api.StoredMediaObject{}
	}
	s.data[key] = &api.StoredMediaObject{Bytes: slices.Clone(data), ContentType: mime}
	return nil
}
func (s *memoryStore) Get(_ context.Context, key string) (*api.StoredMediaObject, error) {
	return s.data[key], nil
}
func (s *memoryStore) Delete(_ context.Context, key string) error {
	s.deleted = append(s.deleted, key)
	delete(s.data, key)
	return nil
}
func (s *memoryStore) DeleteBatch(_ context.Context, keys []string) ([]DeleteFailure, error) {
	s.batch = keys
	return s.failures, s.batchErr
}

func TestFileStorageScopesAndFormats(t *testing.T) {
	for _, tc := range []struct{ kind, mime, suffix string }{
		{"documents", "application/pdf", ".pdf"}, {"audio", "audio/mpeg", ".mp3"}, {"audio", "audio/mp4", ".m4a"}, {"audio", "audio/aac", ".m4a"}, {"audio", "audio/ogg", ".ogg"}, {"audio", "audio/webm", ".webm"}, {"audio", "audio/x-wav", ".wav"},
	} {
		t.Run(tc.mime, func(t *testing.T) {
			store := new(memoryStore)
			s := Storage{Store: store, Demo: true}
			file := Upload{ContentType: tc.mime, Data: []byte("content")}
			prefix := "/media/public?key=public/demo/audio/member-name/shared/"
			if tc.kind == "documents" {
				file.Name = "Résumé.PDF"
				prefix = "/api/media/private?key=private/documents/member-name/shared/"
			}
			ref, err := s.StoreFile(t.Context(), tc.kind, " member / name ", "", file)
			if err != nil || !strings.HasPrefix(ref, prefix) || !strings.HasSuffix(ref, tc.suffix) {
				t.Fatal(ref, err)
			}
			got, err := s.Load(t.Context(), " "+api.ExtractKey(ref)+" ")
			if err != nil || got == nil || string(got.Bytes) != "content" || got.ContentType != tc.mime {
				t.Fatal(got, err)
			}
			if err = s.Delete(t.Context(), ref); err != nil || len(store.data) != 0 {
				t.Fatal(store.data, err)
			}
		})
	}
}
func TestInvalidUploadsDoNotWrite(t *testing.T) {
	store := new(memoryStore)
	s := Storage{Store: store}
	for _, tc := range []struct {
		kind, owner, mime string
		size              int
	}{
		{"other", "u", "image/jpeg", 1}, {"documents", "u", "application/json", 1}, {"documents", "u", "text/plain", 10485761}, {"audio", "u", "audio/flac", 1}, {"audio", "u", "audio/ogg", 0}, {"audio", "..", "audio/ogg", 1}, {"audio", "", "audio/ogg", 1},
	} {
		if ref, err := s.StoreFile(t.Context(), tc.kind, tc.owner, "", Upload{ContentType: tc.mime, Data: make([]byte, tc.size)}); ref != "" || err != nil {
			t.Fatal(tc, ref, err)
		}
	}
	if len(store.data) != 0 {
		t.Fatal(store.data)
	}
	store.failSuffix = ".mp3"
	if ref, err := s.StoreFile(t.Context(), "audio", "u", "", Upload{ContentType: "audio/mpeg", Data: []byte("x")}); err == nil || ref != "" {
		t.Fatal("published despite failed write")
	}
}

// Exercise the converter process boundary without an ImageMagick installation.
func fakeConverter(t *testing.T) string {
	t.Helper()
	dir := t.TempDir()
	script := "#!/bin/sh\n[ \"$2\" = -auto-orient ] && [ \"$3\" = -strip ] || exit 1\nprintf '%s %s' \"$5\" \"$7\" > \"$8\"\n"
	if err := os.WriteFile(filepath.Join(dir, "convert"), []byte(script), 0700); err != nil {
		t.Fatal(err)
	}
	t.Setenv("PATH", dir)
	tmp := t.TempDir()
	t.Setenv("TMPDIR", tmp)
	return tmp
}
func TestImageVariantsScopeDeduplicationAndCleanup(t *testing.T) {
	tmp := fakeConverter(t)
	store := new(memoryStore)
	upload := Upload{Name: "photo.invalid-ext", ContentType: "IMAGE/PNG; charset=binary", Data: []byte("photo")}
	for _, tc := range []struct {
		name, entity, prefix string
		demo, operator       bool
	}{
		{"private", "photo", "private", false, false}, {"member branding", "deployment-branding-logo", "private", false, false}, {"operator", "deployment-branding-logo", "public/branding", false, true}, {"demo", "photo", "public/demo", true, false},
	} {
		t.Run(tc.name, func(t *testing.T) {
			s := Storage{Store: store, Demo: tc.demo, Operator: tc.operator}
			set, err := s.StoreImageSet(t.Context(), "user", tc.entity, upload, true)
			if err != nil || set == nil || set.ImageURL != set.LargeURL {
				t.Fatal(set, err)
			}
			key := api.ManagedImageSetGroupKey(set.OriginalURL)
			if !strings.HasPrefix(key, tc.prefix+"/images/user/"+tc.entity+"/import-") {
				t.Fatal(key)
			}
			for url, want := range map[string]string{set.OriginalURL: "photo", set.SmallURL: "128x128> 76", set.MediumURL: "640x640> 82", set.LargeURL: "1280x1280> 86"} {
				obj := store.data[api.ExtractKey(url)]
				if obj == nil || string(obj.Bytes) != want || url != set.OriginalURL && obj.ContentType != "image/webp" {
					t.Fatalf("%s: %+v", url, obj)
				}
			}
			again, err := s.StoreImageSet(t.Context(), "user", tc.entity, upload, true)
			if err != nil || again == nil || *again != *set || len(store.data) != 4 {
				t.Fatal("duplicate import", err)
			}
			if err = s.Delete(t.Context(), set.SmallURL); err != nil || len(store.data) != 0 {
				t.Fatal(store.data, err)
			}
		})
	}
	s := Storage{Store: store}
	store.failSuffix = "medium.webp"
	if set, err := s.StoreImageSet(t.Context(), "user", "", upload, false); set != nil || err == nil || len(store.data) > 0 {
		t.Fatal("partial upload remained", err)
	}
	if set, err := s.StoreImageSet(t.Context(), "user", "photo", upload, true); set != nil || err == nil || len(store.data) != 2 {
		t.Fatal("shared import was deleted", err)
	}
	if entries, err := os.ReadDir(tmp); err != nil || len(entries) != 0 {
		t.Fatal("temporary files", entries, err)
	}
}

func TestImageImportRechecksRedirectsAndEnforcesByteLimit(t *testing.T) {
	fakeConverter(t)
	old := imageHTTP
	t.Cleanup(func() { imageHTTP = old })
	for _, tc := range []struct {
		path  string
		calls int
		ok    bool
	}{
		{"redirect", 2, true}, {"loop", 4, false}, {"local", 1, false}, {"missing", 1, false}, {"large", 1, false}, {"stream", 1, false}, {"empty", 1, false}, {"bad-type", 1, false},
	} {
		t.Run(tc.path, func(t *testing.T) {
			calls := 0
			imageHTTP = &http.Client{CheckRedirect: old.CheckRedirect, Transport: testhttp.Transport(func(r *http.Request) (*http.Response, error) {
				calls++
				if r.Host != "photos.example" || r.Header.Get("Accept") != acceptImage {
					t.Fatal(r.URL)
				}
				resp := &http.Response{Request: r, StatusCode: 200, Header: http.Header{}, ContentLength: -1}
				body := "photo"
				switch r.URL.Path {
				case "/redirect", "/loop", "/local":
					resp.StatusCode = 302
					resp.Header.Set("Location", map[string]string{"/redirect": "/pic.PNG", "/loop": "/loop", "/local": "http://x.localhost/a.png"}[r.URL.Path])
				case "/missing":
					resp.StatusCode = 404
				case "/large":
					resp.ContentLength = imageLimit + 1
				case "/stream":
					body = strings.Repeat("a", imageLimit+1)
					resp.Header.Set("Content-Type", "image/png")
				case "/empty":
					body = ""
				}
				resp.Body = io.NopCloser(strings.NewReader(body))
				return resp, nil
			})}
			s := Storage{Store: new(memoryStore)}
			got, err := s.ImportImageSet(t.Context(), "user", "avatar", "https://photos.example/"+tc.path)
			if err != nil || calls != tc.calls || (got != nil) != tc.ok {
				t.Fatal(got, calls, err)
			}
		})
	}
	for _, addr := range []string{"127.0.0.1:80", "[::1]:80", "10.0.0.1:80", "bad"} {
		if conn, err := imageDial(t.Context(), "tcp", addr); err == nil || conn != nil {
			t.Fatal(addr)
		}
	}
}
