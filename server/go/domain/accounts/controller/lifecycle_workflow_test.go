package controller

import (
	"context"
	"net/http"
	"net/http/httptest"
	"net/url"
	"strings"
	"testing"

	"github.com/fssrepository/myscoutee-base/server/go/domain/accounts/service"
	mt "github.com/fssrepository/myscoutee-base/server/go/internal/mongotest"
	"go.mongodb.org/mongo-driver/v2/bson"
	"go.mongodb.org/mongo-driver/v2/mongo"
)

func TestAccountDeletionOnlySchedulesAuthenticatedProfile(t *testing.T) {
	const path = "/auth/me/delete"
	current := entryUser().User
	current["_id"] = "row"
	read := mt.Rows("users", current)
	for _, tc := range []struct {
		name, body string
		want       int
		submitted  bool
		replies    []bson.D
	}{
		{"multiple documents", "{} {}", 400, false, nil},
		{"malformed", "{", 400, false, nil},
		{"no user", "{}", 200, false, []bson.D{mt.Rows("users"), mt.Rows("users")}},
		{"unavailable", "", 503, false, []bson.D{mt.Failure()}},
		{"update failed", "{}", 503, false, []bson.D{read, mt.Failure()}},
		{"pending count failed", "{}", 503, false, []bson.D{read, mt.Value(current), mt.Written(1), mt.Failure()}},
		{"audit failed", "{}", 503, false, []bson.D{read, mt.Value(current), mt.Written(1), mt.Written(1), mt.Failure()}},
		{"changed while scheduling", `{"userId":"someone-else"}`, 200, true, []bson.D{read, mt.Value(nil), read, mt.Value(current), mt.Written(1), mt.Written(1), mt.Written(1)}},
	} {
		t.Run(tc.name, func(t *testing.T) {
			f := mt.New(t, tc.replies...)
			a := entryAuth(t, f)
			mux := http.NewServeMux()
			a.RegisterLifecycle(mux, nil)
			w := entryRequest(mux, "POST", path, tc.body, entryUser())
			if w.Code != tc.want || len(f.Commands) != len(tc.replies) || strings.Contains(w.Body.String(), `"submitted":true`) != tc.submitted {
				t.Fatal(w.Code, w.Body, len(f.Commands))
			}
			if tc.submitted {
				audit := f.Commands[len(f.Commands)-1].Lookup("documents", "0").Document()
				if audit.Lookup("userId").StringValue() != "member" || audit.Lookup("metadata").StringValue() != "status:D" || f.Commands[3].Lookup("update", "$set", "previousProfileStatus").StringValue() != "public" {
					t.Fatal(audit)
				}
			}
		})
	}
	f := mt.New(t, mt.Rows("policies"), mt.Failure())
	mux := http.NewServeMux()
	entryAuth(t, f).RegisterLifecycle(mux, nil)
	for _, tc := range []struct {
		body string
		want int
	}{{`{"userId":"other"}`, 403}, {"{}", 403}, {"{}", 503}} {
		r := httptest.NewRequest("POST", path, strings.NewReader(tc.body))
		w := httptest.NewRecorder()
		mux.ServeHTTP(w, service.WithDelegatedActor(r, entryUser()))
		if w.Code != tc.want {
			t.Fatal(tc, w.Code)
		}
	}
	if len(f.Commands) != 2 || f.Commands[0].Lookup("filter", "policyKey").StringValue() != "user.profile.delete" {
		t.Fatal(f.Commands)
	}
}

func TestFacebookDeletionAcknowledgesUnknownAndExistingUsersAlike(t *testing.T) {
	t.Setenv("EMAIL_BASE_URL", "https://app.example.test/")
	const path = "/auth/facebook/data-deletion"
	const proof = "JKNNH6sR5FS_cX7rd2MQqCbQ7yuTr2qhD_1Eze7FQ4Q.eyJhbGdvcml0aG0iOiJITUFDLVNIQTI1NiIsInVzZXJfaWQiOiIxMjM0NTY3ODkwIn0"
	row := bson.M{"_id": "row", "userId": "member", "profileStatus": "deleted", "accountPurgePendingCounterTracked": true}
	user := mt.Rows("users", row)
	f := mt.New(t, mt.Failure(), user, mt.Failure(), mt.Rows("users"), user, user, mt.Value(row), mt.Written(1), mt.Written(1))
	a := entryAuth(t, f)
	mux := http.NewServeMux()
	a.RegisterLifecycle(mux, nil)
	post := func(body string, want int) string {
		t.Helper()
		r := httptest.NewRequest("POST", path, strings.NewReader(body))
		r.Header.Set("Content-Type", "application/x-www-form-urlencoded")
		w := httptest.NewRecorder()
		mux.ServeHTTP(w, r)
		if w.Code != want {
			t.Fatal(body, w.Code, w.Body, len(f.Commands))
		}
		return w.Body.String()
	}
	request := url.Values{"signed_request": {proof}}.Encode()
	post("%zz", 400)
	post("", 400)
	post(request, 503)
	a.config.FacebookAppSecret = "fixture"
	post("signed_request=invalid", 400)
	post(request, 503)
	post(request, 503)
	unknown := post(request, 200)
	known := post(request, 200)
	if unknown != known || !strings.Contains(known, "https://app.example.test/api/auth/facebook/data-deletion/status?code=") || strings.Contains(known, "1234567890") {
		t.Fatal(unknown, known)
	}
	if len(f.Commands) != 9 || f.Commands[8].Lookup("documents", "0", "metadata").StringValue() != "facebook-data-deletion" {
		t.Fatal(f.Commands)
	}
	for _, tc := range []struct{ query, text string }{{"", "No confirmation code"}, {"?code=%3Ctest%3E", "&lt;test&gt;"}} {
		w := entryRequest(mux, "GET", path+"/status"+tc.query, "", nil)
		if w.Code != 200 || w.Header().Get("Content-Type") != "text/html; charset=utf-8" || !strings.Contains(w.Body.String(), tc.text) {
			t.Fatal(w.Code, w.Body)
		}
	}
}

func TestRequireOperatorChecksDemoProfile(t *testing.T) {
	f := mt.New(t)
	a := entryAuth(t, f)
	handler := a.RequireOperator(func(w http.ResponseWriter, _ *http.Request, _ service.Accounts, _ *service.Principal) {
		w.WriteHeader(204)
	})
	p := entryUser()
	for _, tc := range []struct {
		operator, stored bool
		want             int
	}{{false, false, 403}, {true, false, 403}, {true, true, 204}} {
		p.Operator, p.User["operator"] = tc.operator, tc.stored
		if w := entryRequest(handler, "GET", "/admin", "", p); w.Code != tc.want {
			t.Fatal(tc, w.Code)
		}
	}
	r := httptest.NewRequest("GET", "/admin", nil)
	r.Header.Set("X-App-Session-Kind", "demo")
	r.Header.Set("Authorization", "Bearer invalid")
	w := httptest.NewRecorder()
	handler.ServeHTTP(w, r)
	if w.Code != 401 {
		t.Fatal(w.Code)
	}
}

func TestDeletionRetryLimitAndStatusDelivery(t *testing.T) {
	user := bson.M{"_id": "row", "userId": "member", "status": "D", "profileStatus": "deleted", "accountPurgePendingCounterTracked": true}
	var replies []bson.D
	for range 5 {
		replies = append(replies, mt.Rows("users", user), mt.Value(nil))
	}
	replies = append(replies, mt.Rows("users", user), mt.Value(user), mt.Written(1))
	f := mt.New(t, replies...)
	a := entryAuth(t, f)
	accounts := a.Select(httptest.NewRequest("POST", "/", nil))
	calls := 0
	lifecycle := service.Lifecycle{Redis: a.db.Redis, Observer: &service.StatusObserver{Changed: func(_ context.Context, _ *mongo.Database, row bson.M) error {
		calls++
		if row["profileStatusWork"] == nil || row["userId"] != "member" {
			t.Fatal(row)
		}
		return mongo.ErrNoDocuments
	}}}
	if ok, err := lifecycle.ScheduleDeletion(t.Context(), accounts, "member", ""); err != mongo.ErrNoDocuments || ok || calls != 0 {
		t.Fatal(ok, err, calls)
	}
	if ok, err := lifecycle.ScheduleDeletion(t.Context(), accounts, "member", ""); err != nil || !ok || calls != 1 {
		t.Fatal(ok, err, calls)
	}
	if len(f.Commands) != 13 || f.Commands[12].Lookup("documents", "0", "metadata").StringValue() != "status:D" {
		t.Fatal(f.Commands)
	}
}
