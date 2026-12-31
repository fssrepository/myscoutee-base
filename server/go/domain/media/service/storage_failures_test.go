package service

import (
	"context"
	"errors"
	"github.com/fssrepository/myscoutee-base/server/go/internal/testhttp"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"testing"
	"testing/iotest"
)

func TestStorageWithoutCredentialsOrKeys(t *testing.T) {
	t.Setenv("MEDIA_ENABLED", "true")
	t.Setenv("SPRING_PROFILES_ACTIVE", "prod")
	for _, name := range []string{"MINIO_ROOT_USER", "MINIO_ROOT_PASSWORD", "MEDIA_OBJECT_STORE_ACCESS_KEY", "MEDIA_OBJECT_STORE_SECRET_KEY"} {
		t.Setenv(name, "")
	}
	if NewObjectStore() != nil {
		t.Fatal("missing production credentials")
	}
	t.Setenv("MINIO_ROOT_USER", "user")
	if NewObjectStore() != nil {
		t.Fatal("missing secret")
	}
	t.Setenv("MINIO_ROOT_PASSWORD", "secret")
	s := NewObjectStore()
	if s == nil {
		t.Fatal("missing object store")
	}
	if err := s.Delete(t.Context(), " "); err != nil {
		t.Fatal(err)
	}
	if failures, err := s.DeleteBatch(t.Context(), nil); err != nil || len(failures) != 0 {
		t.Fatal(failures, err)
	}
	ctx, cancel := context.WithCancel(t.Context())
	cancel()
	if err := s.Put(ctx, "file", "text/plain", []byte("upload")); !errors.Is(err, context.Canceled) {
		t.Fatal(err)
	}
	if got, err := s.Get(ctx, "file"); got != nil || !errors.Is(err, context.Canceled) {
		t.Fatal(got, err)
	}
	if got, err := s.DeleteBatch(ctx, []string{"file"}); got != nil || !errors.Is(err, context.Canceled) {
		t.Fatal(got, err)
	}
}

func TestObjectStoreReportsBucketAndBatchFailures(t *testing.T) {
	t.Setenv("MEDIA_ENABLED", "true")
	t.Setenv("MEDIA_BUCKET", "media")
	t.Setenv("MEDIA_OBJECT_STORE_PATH_STYLE", "true")
	t.Setenv("MEDIA_OBJECT_STORE_ACCESS_KEY", "user")
	t.Setenv("MEDIA_OBJECT_STORE_SECRET_KEY", "secret")
	for _, tc := range []struct {
		name       string
		head, puts int
	}{
		{"lookup denied", 403, 0}, {"creation denied", 404, 1}, {"write denied", 200, 1}, {"bucket removed twice", 200, 2},
	} {
		t.Run(tc.name, func(t *testing.T) {
			puts := 0
			server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				w.Header().Set("Content-Type", "application/xml")
				switch r.Method {
				case "HEAD":
					w.WriteHeader(tc.head)
					return
				case "PUT":
					puts++
					if tc.puts == 2 {
						w.WriteHeader(404)
						io.WriteString(w, "<Error><Code>NoSuchBucket</Code></Error>")
						return
					}
				case "GET":
					if strings.HasSuffix(r.URL.Path, "/partial") {
						w.Header().Set("Content-Length", "5")
						io.WriteString(w, "xx")
					}
					return
				case "POST":
				default:
					t.Error(r.Method)
				}
				w.WriteHeader(403)
				io.WriteString(w, "<Error><Code>AccessDenied</Code></Error>")
			}))
			t.Setenv("MEDIA_OBJECT_STORE_ENDPOINT", server.URL)
			s := NewObjectStore()
			err := s.Put(t.Context(), "photo", "image/png", []byte("image"))
			if tc.name == "write denied" {
				if got, err := s.Get(t.Context(), "empty"); got != nil || err != nil {
					t.Error(got, err)
				}
				if got, err := s.Get(t.Context(), "partial"); got != nil || err == nil {
					t.Error(got, err)
				}
				got, err := s.DeleteBatch(t.Context(), []string{"first", "second"})
				if err != nil || !slices.Equal(got, []DeleteFailure{{"first", "AccessDenied"}, {"second", "AccessDenied"}}) {
					t.Error(got, err)
				}
			}
			server.Close()
			if err == nil || puts != tc.puts {
				t.Fatal(err, puts)
			}
		})
	}
}

func TestImageImportRejectsUnreadableResponses(t *testing.T) {
	old := imageHTTP
	t.Cleanup(func() { imageHTTP = old })
	offline := errors.New("source offline")
	imageHTTP = &http.Client{Transport: testhttp.Transport(func(r *http.Request) (*http.Response, error) {
		switch r.URL.Path {
		case "/offline":
			return nil, offline
		case "/missing":
			return &http.Response{StatusCode: 302, Request: r, Body: http.NoBody}, nil
		case "/broken":
			return &http.Response{StatusCode: 200, Request: r, Body: io.NopCloser(iotest.ErrReader(offline))}, nil
		default:
			t.Fatal(r.URL)
			return nil, nil
		}
	})}
	s := Storage{Store: new(memoryStore)}
	for _, url := range []string{"%", "relative", "http://localhost/photo", "https://name@photos.example/", "ftp://photos.example/path", "https://photos.example/missing"} {
		if got, err := s.ImportImageSet(t.Context(), "u", "e", url); got != nil || err != nil {
			t.Error(url, got, err)
		}
	}
	for _, url := range []string{"https://photos.example/offline", "https://photos.example/broken"} {
		if got, err := s.ImportImageSet(t.Context(), "u", "e", url); got != nil || !errors.Is(err, offline) {
			t.Error(url, got, err)
		}
	}
}

type unavailableDeletes struct {
	memoryStore
	stopAt string
}

func (s *unavailableDeletes) Delete(ctx context.Context, key string) error {
	if strings.HasSuffix(key, s.stopAt) {
		return errors.New("delete denied")
	}
	return s.memoryStore.Delete(ctx, key)
}
func TestImageUploadFailures(t *testing.T) {
	ctx := t.Context()
	photo := Upload{"avatar", "image/png", []byte("photo")}
	disabled := Storage{}
	if got, err := disabled.ImportImageSet(ctx, "u", "e", "https://photos.example/source"); got != nil || err != nil {
		t.Fatal(got, err)
	}
	if ref, err := disabled.StoreFile(ctx, "audio", "u", "e", photo); ref != "" || err != nil {
		t.Fatal(ref, err)
	}
	if got, err := disabled.StoreImageSet(ctx, "u", "e", photo, false); got != nil || err != nil {
		t.Fatal(got, err)
	}
	mem := new(memoryStore)
	s := Storage{Store: mem}
	for _, storage := range []Storage{s, disabled} {
		if obj, err := storage.Load(ctx, " "); obj != nil || err != nil {
			t.Fatal(obj, err)
		}
		if err := storage.Delete(ctx, " "); err != nil {
			t.Fatal(err)
		}
	}
	for _, tc := range []struct {
		owner, entity string
		input         Upload
	}{
		{"", "a", photo}, {"u", "", photo}, {"..", "a", photo}, {"u", "a", Upload{ContentType: "image/gif"}},
	} {
		if set, err := s.StoreImageSet(ctx, tc.owner, tc.entity, tc.input, true); set != nil || err != nil {
			t.Fatal(set, err)
		}
	}
	if len(mem.data) != 0 || len(mem.deleted) != 0 {
		t.Fatal("invalid image touched storage")
	}
	for mime, ext := range map[string]string{"image/png": ".png", "image/webp": ".webp", "image/gif": ".gif", "image/svg+xml": ".svg", "audio/other": ".audio", "image/jpeg": ".jpg"} {
		if got := extension("photo.", mime); got != ext {
			t.Error(mime, got)
		}
	}
	for i, stop := range []string{"original", "small.webp", "medium.webp", "large.webp"} {
		store := &unavailableDeletes{stopAt: stop}
		if err := (Storage{Store: store}).deleteGroup(ctx, "group"); err == nil || len(store.deleted) != i {
			t.Error(stop, err, store.deleted)
		}
	}
	mem.failSuffix = "original"
	if got, err := s.StoreImageSet(ctx, "u", "a", photo, false); got != nil || err == nil || len(mem.data) != 0 {
		t.Fatal(got, err)
	}
	mem.failSuffix = ""
	dir := t.TempDir()
	t.Setenv("PATH", dir)
	for _, mode := range []string{"missing scratch", "missing converter", "missing output", "empty output"} {
		t.Run(mode, func(t *testing.T) {
			switch mode {
			case "missing scratch":
				t.Setenv("TMPDIR", filepath.Join(dir, "missing"))
			case "missing output", "empty output":
				script := "#!/bin/sh\nexit 0\n"
				if mode == "empty output" {
					script = "#!/bin/sh\n: > \"$8\"\n"
				}
				if err := os.WriteFile(filepath.Join(dir, "convert"), []byte(script), 0700); err != nil {
					t.Fatal(err)
				}
			}
			if got, err := s.StoreImageSet(ctx, "u", "a", photo, false); got != nil || err == nil || len(mem.data) != 0 {
				t.Fatal(got, err, mem.data)
			}
		})
	}
}
