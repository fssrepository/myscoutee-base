package controller

import (
	"io"
	"mime/multipart"
	"net/http"
	"net/http/httptest"
	"net/textproto"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"testing"

	"github.com/fssrepository/myscoutee-base/server/go/domain/accounts/service"
	chat "github.com/fssrepository/myscoutee-base/server/go/domain/chat/controller"
	"github.com/fssrepository/myscoutee-base/server/go/domain/media/api"
	"github.com/fssrepository/myscoutee-base/server/go/internal/accounttest"
	mt "github.com/fssrepository/myscoutee-base/server/go/internal/mongotest"
	"go.mongodb.org/mongo-driver/v2/bson"
)

func TestRegisteredMediaUsesCookieRealmAndValidatesBodies(t *testing.T) {
	for _, enabled := range []bool{false, true} {
		t.Setenv("MEDIA_ENABLED", strconv.FormatBool(enabled))
		t.Setenv("MEDIA_OBJECT_STORE_ACCESS_KEY", "local")
		t.Setenv("MEDIA_OBJECT_STORE_SECRET_KEY", "temporary")
		auth, db := accounttest.New(t, mt.Failure())
		mux := http.NewServeMux()
		if s := Register(mux, auth, chat.ChatState{}, nil); (s != nil) != enabled {
			t.Fatal(enabled)
		}
		r := httptest.NewRequest("GET", "/media/private?key=private/images/member/original", nil)
		r.AddCookie(&http.Cookie{Name: "myscoutee_media_session", Value: "demo.bWVtYmVy." + strings.Repeat("a", 64)})
		w := httptest.NewRecorder()
		mux.ServeHTTP(w, r)
		if w.Code != 503 || w.Header().Get("Cache-Control") != "no-store" || len(db.Commands) != 2 {
			t.Fatal(w.Code, len(db.Commands))
		}
		for _, kind := range []string{"images", "audio", "documents", "images/import"} {
			w = httptest.NewRecorder()
			mux.ServeHTTP(w, accounttest.Member("POST", "/media/"+kind, "bad"))
			if w.Code != 400 {
				t.Error(kind, w.Code)
			}
		}
	}
}

func mediaPart(t *testing.T, path, kind, contentType string, size int) *http.Request {
	t.Helper()
	var b strings.Builder
	b.Grow(size + 1024)
	writer := multipart.NewWriter(&b)
	for key, v := range map[string]string{"ownerId": "member", "entityId": "record"} {
		if err := writer.WriteField(key, v); err != nil {
			t.Fatal(err)
		}
	}
	part, err := writer.CreatePart(textproto.MIMEHeader{"Content-Disposition": {`form-data; name="` + kind + `"; filename="source"`}, "Content-Type": {contentType}})
	if err != nil {
		t.Fatal(err)
	}
	const chunkSize = 4096
	chunk := strings.Repeat("a", min(size, chunkSize))
	for size > 0 {
		n := min(size, chunkSize)
		if _, err = io.WriteString(part, chunk[:n]); err != nil {
			t.Fatal(err)
		}
		size -= n
	}
	if err = writer.Close(); err != nil {
		t.Fatal(err)
	}
	req := accounttest.Member("POST", "/media/"+path, b.String())
	req.Header.Set("Content-Type", writer.FormDataContentType())
	return req
}

func TestUploadPermissionsAndStorageResponses(t *testing.T) {
	t.Setenv("SPRING_PROFILES_ACTIVE", "prod")
	t.Setenv("MEMBER_USER", "")
	dir := t.TempDir()
	if err := os.WriteFile(filepath.Join(dir, "convert"), []byte("#!/bin/sh\nprintf converted > \"$8\"\n"), 0700); err != nil {
		t.Fatal(err)
	}
	t.Setenv("PATH", dir)
	permit := func(key string) []bson.D {
		policy := mt.Rows("accessPolicyDefinitions", bson.M{"resourceType": "user", "permission": key, "required": bson.A{"actorMatchesSubject", "noExplicitDeny"}})
		return []bson.D{policy, mt.Rows("accessGrants")}
	}
	allowed := permit("user.media.upload")
	denied := []bson.D{mt.Rows("accessPolicyDefinitions")}
	for _, tc := range []struct {
		name, path, part, mime string
		status                 int
		replies                []bson.D
	}{
		{"document", "documents", "document", "application/pdf", 200, allowed},
		{"invalid document", "documents", "document", "image/png", 400, allowed},
		{"invalid audio", "audio", "audio", "text/plain", 503, allowed},
		{"document denied", "documents", "document", "application/pdf", 403, denied},
		{"photo", "images", "image", "image/png", 200, allowed},
		{"photo denied", "images", "image", "image/png", 403, denied},
		{"import denied", "images/import", "", "", 403, denied},
		{"source unavailable", "images/import", "", "", 200, permit("user.media.import")},
		{"oversize", "audio", "audio", "audio/ogg", 413, nil},
	} {
		t.Run(tc.name, func(t *testing.T) {
			auth, db := accounttest.New(t, tc.replies...)
			var req *http.Request
			if tc.path == "images/import" {
				req = accounttest.Member("POST", "/media/images/import", `{"ownerId":"member","imageUrl":"http://localhost/photo"}`)
			} else {
				size := 4
				if tc.status == 413 {
					size = maxUpload
				}
				req = mediaPart(t, tc.path, tc.part, tc.mime, size)
			}
			store := new(simpleStore)
			w := httptest.NewRecorder()
			(Media{store: store}).upload(w, req, auth.Select(req), &service.Principal{User: bson.M{"userId": "member"}})
			if w.Code != tc.status || len(db.Commands) != len(tc.replies)+1 {
				t.Fatal(w.Code, w.Body, len(db.Commands))
			}
			if len(tc.replies) > 0 {
				want := "user.media.upload"
				if tc.path == "images/import" {
					want = "user.media.import"
				}
				if db.Commands[1].Lookup("filter", "policyKey").StringValue() != want {
					t.Fatal(db.Commands[1])
				}
			}
			if tc.status == 200 && tc.path != "images/import" {
				if !strings.HasPrefix(store.key, "private/"+tc.path+"/member/record/") || !strings.Contains(w.Body.String(), store.key) {
					t.Fatal(store.key, w.Body)
				}
				if tc.path == "images" && (!strings.Contains(w.Body.String(), "small.webp") || !strings.Contains(w.Body.String(), "medium.webp") || !strings.Contains(w.Body.String(), "original")) {
					t.Fatal(w.Body)
				}
			} else if store.file != nil {
				t.Fatal("unexpected object write")
			}
		})
	}
	if got := imageResponse(&api.StoredImageSet{}); got["uploaded"] != false || got["url"] != nil {
		t.Fatal(got)
	}
}
