package controller

import (
	"context"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"

	"github.com/fssrepository/myscoutee-base/server/go/domain/accounts/service"
	mt "github.com/fssrepository/myscoutee-base/server/go/internal/mongotest"
	"go.mongodb.org/mongo-driver/v2/bson"
	"go.mongodb.org/mongo-driver/v2/mongo"
)

func TestLoadedLocationChecksBothProfiles(t *testing.T) {
	t.Setenv("AUTH_REGION_SECURITY_ENABLED", "true")
	req := httptest.NewRequest("GET", "/auth/me/profile-ext?latitude=1&longitude=2", nil)
	parent := mt.Rows("users", bson.M{"userId": "parent"})
	country := mt.Rows("countryPartitions", bson.M{"index": 0, "partitionKey": "hu"})
	for _, tc := range []struct {
		name    string
		status  int
		replies []bson.D
	}{
		{"missing subject", 404, nil},
		{"denied", 403, []bson.D{mt.Rows("policies")}},
		{"parent unavailable", 503, []bson.D{mt.Failure()}},
		{"parent missing", 404, []bson.D{mt.Rows("users"), mt.Rows("users")}},
		{"partition error", 503, []bson.D{parent, mt.Failure()}},
		{"outside", 403, []bson.D{parent, mt.Rows("countryPartitions")}},
		{"retained", 0, []bson.D{mt.Rows("users", bson.M{"userId": "parent", "locationCoordinates": bson.M{}}), mt.Rows("countryPartitions")}},
		{"write error", 503, []bson.D{parent, country, mt.Failure()}},
		{"both", 0, []bson.D{parent, country, mt.Written(1), mt.Written(1)}},
	} {
		t.Run(tc.name, func(t *testing.T) {
			f := mt.New(t, tc.replies...)
			a := entryAuth(t, f).Select(req)
			a.Demo = tc.name != "denied"
			p := entryUser()
			p.User["accountUserId"] = "parent"
			if tc.name == "missing subject" {
				p.User = nil
			}
			if got := loadedLocation(req, a, p); got != tc.status || len(f.Commands) != len(tc.replies) {
				t.Fatal(got, len(f.Commands))
			}
			if tc.name == "both" {
				for i, id := range []string{"parent", "member"} {
					change := f.Commands[i+2].Lookup("updates", "0").Document()
					if change.Lookup("q", "userId").StringValue() != id || change.Lookup("u", "$set", "partitionKey").StringValue() != "hu" {
						t.Fatal(change)
					}
				}
			}
		})
	}
	for _, tc := range []struct {
		profile bson.M
		want    any
	}{
		{bson.M{"partitionKey": " old "}, "old"},
		{bson.M{"partitionKey": " ", "images": bson.A{"other", "https://randomuser.me/x"}}, "country:hu"},
		{bson.M{"images": bson.A{"other"}}, nil},
	} {
		if got := storedPartition(tc.profile, ""); got != tc.want {
			t.Fatal(got)
		}
	}
}

func TestDemoListDefaultsAndPartitionBatch(t *testing.T) {
	t.Setenv("AUTH_REGION_SECURITY_ENABLED", "true")
	if (user{ID: "u", Name: "User", Workspace: new("team")}).selectable("member") {
		t.Fatal("workspace selectable")
	}
	coords := func(lat float64) bson.M { return bson.M{"latitude": lat, "longitude": 2.0} }
	users := mt.Rows("users", bson.M{"workspaceGroupId": "team"}, bson.M{}, bson.M{"userId": "age", "age": 25}, bson.M{"userId": "photo", "images": bson.A{" image "}}, bson.M{"userId": "one", "locationCoordinates": coords(1)}, bson.M{"userId": "two", "locationCoordinates": coords(1)}, bson.M{"userId": "three", "locationCoordinates": coords(3)})
	regions := mt.Rows("countryPartitions", bson.M{"index": 0, "partitionKey": "hu"})
	f := mt.New(t, users, regions, users)
	got, err := (Config{}).list(t.Context(), f.DB, "member", 0)
	if err != nil || len(got) != 5 || got[1]["avatarUrl"] != "image" || got[2]["locationRequired"] != false || got[4]["locationRequired"] != true {
		t.Fatal(got, err)
	}
	if p := f.Commands[1].Lookup("pipeline").Array(); p.Index(4).Document().Lookup("$unionWith", "coll").StringValue() != "countryPartitions" {
		t.Fatal(p)
	}
	if got, err := (Config{}).list(t.Context(), f.DB, "member", 1); err != nil || len(got) != 1 {
		t.Fatal(got, err)
	}
	t.Setenv("AUTH_REGION_SECURITY_ENABLED", "false")
	cfg := Config{Memberships: func(context.Context, *mongo.Database, map[ProfileKey]bool) (map[string][]string, error) {
		return nil, nil
	}}
	f = mt.New(t, mt.Rows("users", bson.M{"userId": "one", "name": "One", "gender": "Man", "locationCoordinates": coords(1)}))
	if got, err := cfg.list(t.Context(), f.DB, "member", 0); err != nil || len(got) != 1 || got[0]["gender"] != "man" || got[0]["locationRequired"] != false {
		t.Fatal(got, err)
	}
}
func TestDemoLookupFailures(t *testing.T) {
	t.Setenv("AUTH_REGION_SECURITY_ENABLED", "true")
	located := mt.Rows("users", bson.M{"userId": "one", "locationCoordinates": bson.M{"latitude": 1.0, "longitude": 2.0}})
	cursor := mt.Rows("users")
	cursor[1].Value.(bson.M)["id"] = int64(1)
	for name, replies := range map[string][]bson.D{
		"find": {mt.Failure()}, "decode": {mt.Rows("users", bson.M{"age": "bad"})},
		"cursor": {cursor, mt.Failure(), mt.Written(1)}, "membership": {located}, "partition": {located, mt.Failure()},
	} {
		t.Run(name, func(t *testing.T) {
			f := mt.New(t, replies...)
			auth := entryAuth(t, f)
			var cfg Config
			if name == "membership" {
				cfg.Memberships = func(context.Context, *mongo.Database, map[ProfileKey]bool) (map[string][]string, error) {
					return nil, context.Canceled
				}
			}
			mux := http.NewServeMux()
			if err := cfg.Register(t.Context(), mux, auth.db); err != nil {
				t.Fatal(err)
			}
			if w := entryRequest(mux, "GET", "/auth/demo-users", "", nil); w.Code != 500 {
				t.Fatal(w.Code)
			}
		})
	}
	f := mt.New(t, mt.Rows("countryPartitions", bson.M{"index": "invalid"}))
	a := entryAuth(t, f)
	if got, err := LocationEligibility(t.Context(), f.DB, &Coordinates{}, a.labels[f.DB], "en"); err != nil || got["eligible"] != false {
		t.Fatal(got, err)
	}
	for query, want := range map[string]int{"longitude=1": 400, "longitude=1&latitude=2": 500} {
		if w := entryRequest(eligibility(a.db, a.labels), "GET", "/auth/eligibility?"+query, "", nil); w.Code != want {
			t.Fatal(query, w.Code)
		}
	}
}

func TestInterfacePermissionsAndProfileFields(t *testing.T) {
	f := mt.New(t, mt.Rows("policies", bson.M{"resourceType": "profile", "permission": "edit"}), mt.Rows("grants"), mt.Failure(), mt.Rows("partitions"))
	a := entryAuth(t, f)
	req := httptest.NewRequest("PATCH", "/", strings.NewReader(`{"id":"member","interfaceMode":"lite"}`))
	if editStatus(req, a.Select(req), &service.Principal{}, "member") != 403 {
		t.Fatal("missing actor")
	}
	w := httptest.NewRecorder()
	interfaceMode(w, req, a.Select(req), entryUser())
	if w.Code != 503 || len(f.Commands) != 3 {
		t.Fatal(w.Code, len(f.Commands))
	}
	w = httptest.NewRecorder()
	interfaceMode(w, httptest.NewRequest("PATCH", "/", strings.NewReader("{}")), a.Select(req), entryUser())
	if w.Code != 400 {
		t.Fatal(w.Code)
	}
	p := entryUser()
	p.User["workspaceGroupId"] = "workspace"
	p.Email = "private@example.org"
	t.Setenv("AUTH_REGION_SECURITY_ENABLED", "false")
	if fields, status := profileFields(t.Context(), a.Select(req), p, bson.M{"locationCoordinates": bson.M{"latitude": 1.0, "longitude": 2.0}}); status != 0 || fields["email"] != nil {
		t.Fatal(status, fields)
	}
}

func TestStandaloneLocationWithoutGate(t *testing.T) {
	t.Setenv("AUTH_REGION_SECURITY_ENABLED", "false")
	f := mt.New(t, mt.Rows("countryPartitions"), mt.Written(1))
	req := httptest.NewRequest("GET", "/auth/me/profile-ext?latitude=1&longitude=2&sessionKind=demo", nil)
	p := entryUser()
	if status := loadedLocation(req, entryAuth(t, f).Select(req), p); status != 0 || p.User["locationCoordinates"] == nil || len(f.Commands) != 2 {
		t.Fatal(status, len(f.Commands))
	}
}
