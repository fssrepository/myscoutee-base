package service

import (
	"errors"
	"io"
	"net/http"
	"net/http/httptest"
	"slices"
	"strings"
	"testing"
	"time"

	"github.com/fssrepository/myscoutee-base/server/go/domain/media/document"
	mt "github.com/fssrepository/myscoutee-base/server/go/internal/mongotest"
	"go.mongodb.org/mongo-driver/v2/bson"
)

func TestS3BucketRecoveryAndPerObjectFailures(t *testing.T) {
	t.Setenv("MEDIA_ENABLED", "false")
	if NewObjectStore() != nil {
		t.Fatal("disabled storage enabled")
	}
	t.Setenv("MEDIA_ENABLED", "true")
	t.Setenv("MEDIA_OBJECT_STORE_PATH_STYLE", "true")
	t.Setenv("MEDIA_BUCKET", "media")
	t.Setenv("MEDIA_OBJECT_STORE_ACCESS_KEY", "example")
	t.Setenv("MEDIA_OBJECT_STORE_SECRET_KEY", "temporary")
	var heads, creates, writes int
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/xml")
		switch r.Method + " " + r.URL.Path {
		case "HEAD /media":
			heads++
			w.WriteHeader(404)
		case "PUT /media":
			creates++
		case "PUT /media/photo":
			writes++
			if writes == 1 {
				w.WriteHeader(404)
				io.WriteString(w, "<Error><Code>NoSuchBucket</Code></Error>")
				return
			}
			if r.Header.Get("Content-Type") != "image/png" {
				t.Error("wrong type")
			}
		case "GET /media/photo":
			w.Header().Set("Content-Type", "image/png")
			io.WriteString(w, "content")
		case "GET /media/gone":
			w.WriteHeader(404)
			io.WriteString(w, "<Error><Code>NoSuchKey</Code></Error>")
		case "POST /media":
			raw, _ := io.ReadAll(r.Body)
			if !r.URL.Query().Has("delete") || strings.Count(string(raw), "<Object>") != 3 {
				t.Errorf("delete: %s", raw)
			}
			io.WriteString(w, "<DeleteResult><Error><Key>a</Key><Code>AccessDenied</Code></Error><Error><Key>b</Key><Code>NoSuchKey</Code></Error></DeleteResult>")
		case "DELETE /media/photo":
			w.WriteHeader(204)
		default:
			t.Errorf("unexpected %s %s", r.Method, r.URL)
			w.WriteHeader(400)
		}
	}))
	defer srv.Close()
	t.Setenv("MEDIA_OBJECT_STORE_ENDPOINT", srv.URL)
	s := NewObjectStore()
	for range 2 {
		if err := s.Put(t.Context(), "photo", "image/png", []byte("content")); err != nil {
			t.Fatal(err)
		}
	}
	if obj, err := s.Get(t.Context(), "photo"); err != nil || obj == nil || string(obj.Bytes) != "content" || obj.ContentType != "image/png" {
		t.Fatal(obj, err)
	}
	if err := s.Delete(t.Context(), "photo"); err != nil {
		t.Fatal(err)
	}
	if obj, err := s.Get(t.Context(), "gone"); err != nil || obj != nil {
		t.Fatal(obj, err)
	}
	if _, err := s.DeleteBatch(t.Context(), make([]string, 1001)); err == nil {
		t.Fatal("accepted oversized batch")
	}
	failures, err := s.DeleteBatch(t.Context(), []string{"a", "b", "c"})
	if err != nil || !slices.Equal(failures, []DeleteFailure{{"a", "AccessDenied"}}) {
		t.Fatal(failures, err)
	}
	srv.Close()
	if heads != 2 || creates != 2 || writes != 3 {
		t.Fatal(heads, creates, writes)
	}
}
func TestMediaDeletionEnqueuesOneIntentPerVariant(t *testing.T) {
	f := mt.New(t, mt.Written(4), mt.Written(4))
	p := MediaDeletionProcessor{DB: f.DB}
	group := "workspace"
	for _, refs := range [][]string{nil, make([]string, 101), {"https://example.org/unmanaged"}, {"small", "/media/public?key=../bad"}} {
		if p.Enqueue(t.Context(), &group, refs) == nil {
			t.Fatal("accepted", refs)
		}
	}
	refs := []string{"/api/media/private?key=private/images/u/avatar/a/small.webp", "/api/media/private?key=private/images/u/avatar/a/large.webp"}
	for range 2 {
		if err := p.Enqueue(t.Context(), &group, refs); err != nil {
			t.Fatal(err)
		}
	}
	if len(f.Commands) != 2 {
		t.Fatal(f.Commands)
	}
	ids := map[string]string{}
	for _, cmd := range f.Commands {
		updates, err := cmd.Lookup("updates").Array().Values()
		if err != nil || len(updates) != 4 || cmd.Lookup("ordered").Boolean() {
			t.Fatal(cmd)
		}
		for _, v := range updates {
			doc := v.Document()
			row := doc.Lookup("u", "$setOnInsert").Document()
			id, key := doc.Lookup("q", "_id").StringValue(), row.Lookup("key").StringValue()
			if !doc.Lookup("upsert").Boolean() || row.Lookup("status").StringValue() != "pending" || row.Lookup("baseGroupId").StringValue() != group || id == "" || ids[key] != "" && ids[key] != id {
				t.Fatal(doc)
			}
			ids[key] = id
		}
	}
	if len(ids) != 4 {
		t.Fatal(ids)
	}
}
func TestDeletionClaimsAndRetries(t *testing.T) {
	now := time.Unix(1700000000, 0)
	rows := func(items ...any) bson.D { return mt.Rows(document.MediaDeletions, items...) }
	for _, tc := range []struct {
		name, code, status string
		attempts           int
		separate           bool
	}{
		{"retry", "SlowDown", "retry", 1, false}, {"third", "SlowDown", "failed", 3, false}, {"forbidden", "AccessDenied", "failed", 1, false}, {"handoff", "Timeout", "retry", 1, true}, {"lost response", "", "retry", 1, false},
	} {
		t.Run(tc.name, func(t *testing.T) {
			group := "group"
			a := document.MediaDeletion{ID: "one", Key: "photo1", Attempts: tc.attempts}
			b := document.MediaDeletion{ID: "two", Key: "photo2", Attempts: 1}
			store := &memoryStore{failures: []DeleteFailure{{a.Key, tc.code}}}
			replies := []bson.D{mt.Written(0), rows(a, b), mt.Written(2), rows(a, b)}
			want := DeletionResult{1, 1}
			if tc.code == "" {
				store.batchErr = errors.New("offline")
				want = DeletionResult{0, 2}
			} else {
				replies = append(replies, mt.Written(1))
			}
			f := mt.New(t, append(replies, mt.Written(want.Failed))...)
			p := MediaDeletionProcessor{DB: f.DB, Store: store, SeparateRetryQueue: tc.separate}
			got, err := p.Process(t.Context(), &group, now, "", "start")
			if err != nil || got != want || !slices.Equal(store.batch, []string{"photo1", "photo2"}) {
				t.Fatal(got, store.batch, err)
			}
			if f.Commands[1].Lookup("limit").AsInt64() != 100 || f.Commands[1].Lookup("filter", "baseGroupId").StringValue() != group {
				t.Fatal(f.Commands[1])
			}
			claim := f.Commands[3].Lookup("filter", "claim").StringValue()
			if claim == "" || f.Commands[2].Lookup("updates", "0", "u", "$set", "claim").StringValue() != claim {
				t.Fatal("unclaimed work")
			}
			if want.Deleted > 0 {
				d := f.Commands[4].Lookup("deletes", "0", "q").Document()
				if d.Lookup("claim").StringValue() != claim || d.Lookup("_id", "$in", "0").StringValue() != "two" {
					t.Fatal(d)
				}
			}
			u := f.Commands[len(f.Commands)-1].Lookup("updates", "0").Document()
			set := u.Lookup("u", "$set").Document()
			if u.Lookup("q", "claim").StringValue() != claim || set.Lookup("status").StringValue() != tc.status {
				t.Fatal(u)
			}
			code := tc.code
			if code == "" {
				code = "OutcomeUnknown"
			}
			if set.Lookup("lastError").StringValue() != code {
				t.Fatal(set)
			}
			if tc.status == "retry" && !tc.separate {
				if set.Lookup("nextAttemptAt").DateTime() != now.Add(time.Minute).UnixMilli() {
					t.Fatal(set)
				}
			} else if u.Lookup("u", "$unset", "nextAttemptAt").Type == 0 {
				t.Fatal(u)
			}
		})
	}
}
func TestDeletionDoesNotAcknowledgeMissingOrUnclaimedWork(t *testing.T) {
	if _, err := (MediaDeletionProcessor{}).Process(t.Context(), nil, time.Now(), "", ""); err == nil {
		t.Fatal("no storage")
	}
	for _, tc := range []struct {
		name    string
		replies []bson.D
		fail    bool
	}{
		{"empty", []bson.D{mt.Written(0), mt.Rows("mediaDeletions")}, false},
		{"lost claim", []bson.D{mt.Written(0), mt.Rows("mediaDeletions", bson.M{"_id": "a"}), mt.Written(0), mt.Rows("mediaDeletions")}, false},
		{"read error", []bson.D{mt.Written(0), mt.Failure()}, true},
	} {
		t.Run(tc.name, func(t *testing.T) {
			f := mt.New(t, tc.replies...)
			store := new(memoryStore)
			result, err := (MediaDeletionProcessor{DB: f.DB, Store: store}).Process(t.Context(), nil, time.Now(), "batch", "")
			if (err != nil) != tc.fail || result != (DeletionResult{}) || store.batch != nil || len(f.Commands) != len(tc.replies) || f.Commands[1].Lookup("filter", "retryTaskId").StringValue() != "batch" {
				t.Fatal(result, err)
			}
		})
	}
}
