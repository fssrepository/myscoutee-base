package controller

import (
	"bytes"
	"context"
	"errors"
	"io"
	"mime/multipart"
	"net/http/httptest"
	"net/textproto"
	"strings"
	"testing"
	"testing/iotest"

	"github.com/fssrepository/myscoutee-base/server/go/domain/accounts/service"
	"github.com/fssrepository/myscoutee-base/server/go/domain/media/api"
	media "github.com/fssrepository/myscoutee-base/server/go/domain/media/service"
	"go.mongodb.org/mongo-driver/v2/bson"
)

type simpleStore struct {
	media.ObjectStore
	key  string
	file *api.StoredMediaObject
	err  error
}

func (s *simpleStore) Put(_ context.Context, key, mime string, data []byte) error {
	s.key = key
	s.file = &api.StoredMediaObject{ContentType: mime, Bytes: bytes.Clone(data)}
	return s.err
}
func (s *simpleStore) Get(_ context.Context, key string) (*api.StoredMediaObject, error) {
	if key != s.key {
		return nil, s.err
	}
	return s.file, s.err
}
func TestMediaResponseBoundary(t *testing.T) {
	for _, tc := range []struct {
		name, key, mime string
		status          int
		public          bool
	}{
		{"document", "private/documents/u/file", "application/pdf", 200, false},
		{"fallback", "private/audio/u/file", "invalid", 200, false},
		{"branding", "public/branding/images/logo", "image/png", 200, true},
		{"invalid", "public/../logo", "", 400, true},
		{"missing", "images/system/missing", "", 404, true},
		{"offline", "public/demo/images/key", "", 503, true},
	} {
		t.Run(tc.name, func(t *testing.T) {
			store := &simpleStore{key: tc.key, file: &api.StoredMediaObject{ContentType: tc.mime, Bytes: []byte("file")}}
			if tc.status == 404 {
				store.file = nil
			}
			if tc.status == 503 {
				store.err = errors.New("offline")
			}
			m := Media{store: store}
			w := httptest.NewRecorder()
			if tc.public {
				m.public(w, httptest.NewRequest("GET", "/media/public?key="+tc.key, nil))
			} else {
				m.load(t.Context(), w, tc.key, false)
			}
			if w.Code != tc.status {
				t.Fatal(w.Code)
			}
			if tc.status != 200 {
				return
			}
			if w.Body.String() != "file" || w.Header().Get("X-Content-Type-Options") != "nosniff" || strings.Contains(w.Header().Get("Cache-Control"), "public") != tc.public {
				t.Fatal(w.Header())
			}
			if tc.name == "fallback" && w.Header().Get("Content-Type") != "application/octet-stream" || tc.name == "document" && w.Header().Get("Content-Disposition") != "attachment" {
				t.Fatal(w.Header())
			}
		})
	}
}
func TestDemoAudioUploadValidation(t *testing.T) {
	for _, tc := range []struct {
		name, kind, part, mime, owner string
		status                        int
	}{
		{"audio", "audio", "audio", "audio/ogg", "user", 200},
		{"wrong part", "audio", "image", "audio/ogg", "user", 400},
		{"missing owner", "audio", "audio", "audio/ogg", "", 400},
		{"invalid image", "images", "image", "text/plain", "user", 503},
		{"missing entity", "documents", "document", "text/plain", "user", 400},
	} {
		t.Run(tc.name, func(t *testing.T) {
			var body bytes.Buffer
			writer := multipart.NewWriter(&body)
			if tc.owner != "" {
				if err := writer.WriteField("ownerId", tc.owner); err != nil {
					t.Fatal(err)
				}
			}
			part, err := writer.CreatePart(textproto.MIMEHeader{"Content-Disposition": {`form-data; name="` + tc.part + `"; filename="clip.ogg"`}, "Content-Type": {tc.mime}})
			if err != nil {
				t.Fatal(err)
			}
			if _, err = part.Write([]byte("audio")); err != nil {
				t.Fatal(err)
			}
			if err = writer.Close(); err != nil {
				t.Fatal(err)
			}
			store := new(simpleStore)
			r := httptest.NewRequest("POST", "/media/"+tc.kind, &body)
			r.Header.Set("Content-Type", writer.FormDataContentType())
			w := httptest.NewRecorder()
			(Media{store: store}).upload(w, r, service.Accounts{Sessions: service.Sessions{Demo: true}}, &service.Principal{User: bson.M{"userId": "user"}})
			if w.Code != tc.status {
				t.Fatal(w.Code, w.Body)
			}
			if tc.status == 200 {
				if !strings.HasPrefix(store.key, "public/demo/audio/user/shared/") || !strings.Contains(w.Body.String(), store.key) || store.file.ContentType != "audio/ogg" {
					t.Fatal(w.Body, store.key)
				}
			} else if store.file != nil {
				t.Fatal("invalid upload saved")
			}
		})
	}
}

func TestMediaImportBody(t *testing.T) {
	const input = `{"ownerId":"user","imageUrl":"http://localhost/photo"}`
	for _, tc := range []struct {
		name, body string
		status     int
	}{
		{"invalid", "{", 400}, {"multiple", input + " {}", 400}, {"padding", input + strings.Repeat(" ", maxUpload), 400}, {"blocked", input, 200},
	} {
		t.Run(tc.name, func(t *testing.T) {
			store := new(simpleStore)
			w := httptest.NewRecorder()
			(Media{store: store}).upload(w, httptest.NewRequest("POST", "/media/images/import", strings.NewReader(tc.body)), service.Accounts{Sessions: service.Sessions{Demo: true}}, &service.Principal{User: bson.M{"userId": "user"}})
			if w.Code != tc.status || store.file != nil || w.Code == 200 && !strings.Contains(w.Body.String(), `"uploaded":false`) {
				t.Fatal(w.Code, w.Body)
			}
		})
	}
}

func TestMediaReadAndUploadFailures(t *testing.T) {
	const key = "private/audio/user/item/clip"
	store := &simpleStore{key: key, file: &api.StoredMediaObject{ContentType: "audio/??"}}
	m := Media{store: store}
	w := httptest.NewRecorder()
	m.load(t.Context(), w, key, false)
	if w.Code != 404 {
		t.Fatal(w.Code)
	}
	store.file.Bytes = []byte("clip")
	w = httptest.NewRecorder()
	m.load(t.Context(), w, key, false)
	if w.Code != 200 || w.Header().Get("Content-Type") != "application/octet-stream" {
		t.Fatal(w.Code, w.Header())
	}
	w = httptest.NewRecorder()
	storeUpload(t.Context(), w, media.Storage{}, "audio", "u", "", nil, iotest.ErrReader(io.ErrUnexpectedEOF))
	if w.Code != 400 {
		t.Fatal(w.Code)
	}
	w = httptest.NewRecorder()
	writeImageUpload(w, &api.StoredImageSet{}, nil)
	if w.Code != 503 {
		t.Fatal(w.Code)
	}
	for path, mime := range map[string]string{"images": "image/png", "audio": "audio/ogg"} {
		store.err = io.ErrClosedPipe
		w = httptest.NewRecorder()
		h := &multipart.FileHeader{Filename: "source", Header: textproto.MIMEHeader{"Content-Type": {mime}}}
		storeUpload(t.Context(), w, media.Storage{Store: store}, path, "u", "entity", h, strings.NewReader("bytes"))
		if w.Code != 503 {
			t.Fatal(path, w.Code)
		}
	}
}
