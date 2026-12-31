package controller

import (
	"context"
	"errors"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"

	"github.com/fssrepository/myscoutee-base/server/go/domain/accounts/service"
	mt "github.com/fssrepository/myscoutee-base/server/go/internal/mongotest"
	"go.mongodb.org/mongo-driver/v2/bson"
	"go.mongodb.org/mongo-driver/v2/mongo"
)

type profileHooks struct {
	fail                   string
	steps                  []string
	extended, registration bool
}

func (h *profileHooks) Enrich(_ context.Context, _ service.Accounts, _ *service.Principal, input, fields bson.M) int {
	h.steps = append(h.steps, "enrich")
	if h.fail == "enrich" {
		return 422
	}
	fields["headline"] = input["name"]
	return 0
}
func (h *profileHooks) JobGroup(_ context.Context, _ *mongo.Database, _ bson.M) (*string, error) {
	h.steps = append(h.steps, "group")
	if h.fail == "group" {
		return nil, errors.New("group unavailable")
	}
	return new("team"), nil
}
func (h *profileHooks) Saved(_ context.Context, _ service.Accounts, _ *service.Principal, body, result bson.M, extended, registration bool) error {
	h.steps = append(h.steps, "saved")
	h.extended, h.registration = extended, registration
	if h.fail == "saved" {
		return errors.New("post-save unavailable")
	}
	result["detail"] = body["detail"]
	return nil
}

func TestProfileWriteSequence(t *testing.T) {
	const path = "/auth/me/profile"
	const input = `{"id":"member","name":"Edited","profileStatus":"public"}`
	stored := mt.Value(bson.M{"userId": "member", "status": "A", "profileStatus": "public", "name": "Edited"})
	duplicate := bson.D{{Key: "ok", Value: 0}, {Key: "code", Value: 11000}, {Key: "errmsg", Value: "duplicate key"}}
	for _, tc := range []struct {
		name, body, fail string
		status           int
		steps            string
		replies          []bson.D
	}{
		{"trailing data", input + " {}", "", 400, "", nil},
		{"trailing padding", input + strings.Repeat(" ", 2<<20), "", 400, "", nil},
		{"malformed", "{", "", 400, "", nil},
		{"no subject", "{}", "", 400, "", nil},
		{"different owner", `{"id":"other"}`, "", 403, "", nil},
		{"unknown status", `{"id":"member","previousProfileStatus":"unknown"}`, "", 400, "", nil},
		{"enrichment", input, "enrich", 422, "enrich", nil},
		{"duplicate", input, "", 409, "enrich", []bson.D{duplicate}},
		{"storage", input, "", 503, "enrich", []bson.D{mt.Failure()}},
		{"removed", input, "", 404, "enrich", []bson.D{mt.Value(nil)}},
		{"group unavailable", input, "group", 503, "enrich group", []bson.D{stored}},
		{"pending job", `{"id":"member","profileStatus":"onboarding"}`, "", 503, "enrich group", []bson.D{stored, mt.Failure()}},
		{"post-save", input, "saved", 503, "enrich group saved", []bson.D{stored}},
		{"success", input, "", 200, "enrich group saved", []bson.D{stored}},
	} {
		t.Run(tc.name, func(t *testing.T) {
			f := mt.New(t, tc.replies...)
			a := entryAuth(t, f)
			mux := http.NewServeMux()
			h := &profileHooks{fail: tc.fail}
			a.RegisterProfileWrites(mux, h)
			w := entryRequest(mux, "POST", path, tc.body, entryUser())
			if w.Code != tc.status || strings.Join(h.steps, " ") != tc.steps || len(f.Commands) != len(tc.replies) {
				t.Fatal(w.Code, h.steps, f.Commands)
			}
			if tc.status == 200 && (h.registration || h.extended || f.Commands[0].Lookup("update", "$set", "headline").StringValue() != "Edited") {
				t.Fatal(h, f.Commands)
			}
		})
	}
	t.Setenv("MYSCOUTEE_CAMPAIGN_MEASUREMENT", "true")
	f := mt.New(t, stored, mt.Written(1))
	a := entryAuth(t, f)
	a.config.MemberUser = "member@example.test"
	p := entryUser()
	p.User["profileStatus"] = "onboarding"
	p.User["accountPurgePendingCounterTracked"] = true
	mux := http.NewServeMux()
	h := &profileHooks{}
	a.RegisterProfileWrites(mux, h)
	r := httptest.NewRequest("POST", path+"-ext", strings.NewReader(`{"profile":`+input+`,"detail":"client"}`))
	w := httptest.NewRecorder()
	mux.ServeHTTP(w, service.WithDelegatedActor(r, p))
	if w.Code != 200 || !h.registration || !h.extended || w.Header().Get("X-MyScoutee-Account-Event") != "completed" || !strings.Contains(w.Body.String(), `"detail":"client"`) {
		t.Fatal(w.Code, w.Body, h)
	}
	if len(f.Commands) != 2 {
		t.Fatal(f.Commands)
	}
	change := f.Commands[1].Lookup("updates", "0").Document()
	if change.Lookup("q", "baseGroupId").StringValue() != "team" || change.Lookup("u", "1", "$set", "runState.pendingCount", "$max", "1", "$add", "1").AsInt64() != -1 {
		t.Fatal(change)
	}
}

func TestProfileLocationGate(t *testing.T) {
	t.Setenv("AUTH_REGION_SECURITY_ENABLED", "true")
	point := bson.M{"latitude": 47.0, "longitude": 19.0}
	for _, input := range []any{"invalid", bson.M{}, bson.M{"latitude": 1.0}, bson.M{"latitude": 91.0, "longitude": 1.0}, bson.M{"latitude": 1.0, "longitude": 181.0}} {
		if _, code := profileFields(t.Context(), service.Accounts{}, entryUser(), bson.M{"locationCoordinates": input}); code != 400 {
			t.Fatal(input, code)
		}
	}
	f := mt.New(t, mt.Failure(), mt.Failure(), mt.Rows("countryPartitions"), mt.Rows("countryPartitions"))
	a := entryAuth(t, f).Select(httptest.NewRequest("POST", "/", nil))
	p := entryUser()
	p.Email = "user@example.org"
	if _, code := profileFields(t.Context(), a, p, bson.M{}); code != 503 {
		t.Fatal(code)
	}
	p.Email = ""
	input := bson.M{"locationCoordinates": point}
	for _, want := range []int{503, 403, 0} {
		if want == 0 {
			p.User["locationCoordinates"] = point
			p.User["partitionKey"] = " region "
		}
		if result, code := profileFields(t.Context(), a, p, input); code != want || want == 0 && result["partitionKey"] != "region" {
			t.Fatal(result, code)
		}
	}
	if got := storedPartition(bson.M{"images": bson.A{"https://randomuser.me/sample"}}, ""); got != "country:hu" {
		t.Fatal(got)
	}
}

func TestReadProfileFailuresAndExtendedShape(t *testing.T) {
	for _, tc := range []struct {
		err  error
		want int
	}{{mongo.ErrNoDocuments, 401}, {errors.New("offline"), 503}, {nil, 200}} {
		f := mt.New(t, mt.Rows("sessions"))
		a := entryAuth(t, f)
		mux := http.NewServeMux()
		a.Register(mux, func(_ context.Context, _ service.Accounts, _ *service.Principal, _ *http.Request, result bson.M) error {
			result["extra"] = true
			return tc.err
		})
		w := entryRequest(mux, "GET", "/auth/me", "", entryUser())
		if w.Code != tc.want || tc.err == nil && !strings.Contains(w.Body.String(), `"extra":true`) {
			t.Fatal(w.Code, w.Body)
		}
	}
	f := mt.New(t)
	mux := http.NewServeMux()
	entryAuth(t, f).Register(mux, nil)
	w := entryRequest(mux, "GET", "/auth/me/profile-ext", "", entryUser())
	if w.Code != 200 || w.Header().Get("Cache-Control") != "no-store" || !strings.Contains(w.Body.String(), `"profileExt":{"profile":`) {
		t.Fatal(w.Code, w.Body)
	}
	for _, query := range []string{"latitude=1", "longitude=1", "latitude=NaN&longitude=10", "latitude=1&longitude=181"} {
		if w := entryRequest(mux, "GET", "/auth/me/profile-ext?"+query, "", entryUser()); w.Code != 400 {
			t.Fatal(query, w.Code)
		}
	}
}
