package controller

import (
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"testing"

	"github.com/fssrepository/myscoutee-base/server/go/common/bootstrap"
	"github.com/fssrepository/myscoutee-base/server/go/domain/accounts/api"
	"github.com/fssrepository/myscoutee-base/server/go/domain/accounts/service"
	"github.com/fssrepository/myscoutee-base/server/go/internal/accounttest"
	mt "github.com/fssrepository/myscoutee-base/server/go/internal/mongotest"
	"go.mongodb.org/mongo-driver/v2/bson"
)

type preferences struct {
	api.DeliveryAccounts
	user  string
	muted bool
}

func (p *preferences) SetMuted(_ context.Context, user string, v bool) error {
	p.user, p.muted = user, v
	return nil
}

func TestInboxRejectsBadWindowsAndMapsOwnerFailures(t *testing.T) {
	auth, db := accounttest.New(t, mt.Value(nil), mt.Rows("userNotifications"), mt.Failure())
	mux := http.NewServeMux()
	Register(mux, auth, true)
	for _, tc := range []struct {
		method, path, body string
		status             int
	}{
		{"GET", "/notifications?limit=invalid", "", 400}, {"GET", "/notifications?limit=1&bucket=invalid", "", 400},
		{"POST", "/notifications/sync", "{} {}", 400},
		{"PUT", "/notifications/preferences", `{"muted":true} {}`, 400},
		{"POST", "/notifications/sync", "{", 400}, {"POST", "/notifications/sync", `{"bucket":"bad"}`, 400},
		{"PUT", "/notifications/preferences", "{", 400}, {"PUT", "/notifications/preferences", "{}", 400},
		{"POST", "/notifications/unknown/read", "", 404}, {"GET", "/notifications", "", 503},
	} {
		w := httptest.NewRecorder()
		mux.ServeHTTP(w, accounttest.Member(tc.method, tc.path, tc.body))
		if w.Code != tc.status {
			t.Error(tc, w.Code)
		}
	}
	w := httptest.NewRecorder()
	r := httptest.NewRequest("GET", "/notifications", nil)
	mux.ServeHTTP(w, service.WithDelegatedActor(r, &service.Principal{User: bson.M{}}))
	if w.Code != 401 || len(db.Commands) != 4 {
		t.Fatal(w.Code, len(db.Commands))
	}
}

func TestInboxPreferencesUseAuthenticatedOwner(t *testing.T) {
	auth, db := accounttest.New(t)
	owner := new(preferences)
	mux := http.NewServeMux()
	RegisterWithAccounts(mux, auth, false, func(demo bool) api.DeliveryAccounts {
		if !demo {
			t.Error("wrong realm")
		}
		return owner
	})
	r := accounttest.Member("PUT", "/notifications/preferences", `{"muted":true,"userId":"different"}`)
	r.Header.Set("X-App-Session-Kind", "demo")
	w := httptest.NewRecorder()
	mux.ServeHTTP(w, r)
	var result map[string]bool
	if w.Code != 200 || json.Unmarshal(w.Body.Bytes(), &result) != nil || !result["muted"] || owner.user != "member" || !owner.muted || len(db.Commands) != 1 {
		t.Fatal(w.Code, w.Body, owner)
	}
}

func TestDeliveryWithoutRegistriesAndInvalidDeviceCleanup(t *testing.T) {
	auth, f := accounttest.New(t, mt.Failure())
	StartDelivery(bootstrap.Databases{}, nil, auth, nil)
	if len(f.Commands) != 1 {
		t.Fatal("worker queried without registry")
	}
	removed, changed, err := removeInvalidDevices(t.Context(), f.DB, []string{"user"}, map[string]bool{"device": true})
	if err == nil || removed != 0 || changed != 0 {
		t.Fatal(removed, changed, err)
	}
}
