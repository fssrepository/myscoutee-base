package controller

import (
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"testing"

	"github.com/fssrepository/myscoutee-base/server/go/common/bootstrap"
	changes "github.com/fssrepository/myscoutee-base/server/go/common/config/mongo"
	"github.com/fssrepository/myscoutee-base/server/go/domain/localization/service"
	mt "github.com/fssrepository/myscoutee-base/server/go/internal/mongotest"
	"go.mongodb.org/mongo-driver/v2/bson"
	"go.mongodb.org/mongo-driver/v2/mongo"
)

func TestLocaleBundleIsScopedAndReusesLoadedCatalog(t *testing.T) {
	catalog := func(label string) *mt.Fixture {
		return mt.New(t,
			mt.Rows("i18n_bundles", bson.M{"lang": "en"}, bson.M{"lang": "HU-hu", "version": " v2 "}, bson.M{"lang": " "}),
			mt.Rows("i18n_messages", bson.M{"lang": "hu", "key": " label ", "value": label}, bson.M{"lang": "hu", "key": "label", "value": "duplicate"}, bson.M{"lang": "hu", "key": " "}, bson.M{"lang": "de", "key": "label"}, bson.M{"lang": "en", "key": "fallback", "value": "default"}))
	}
	real, demo := catalog("member"), catalog("demo")
	db := bootstrap.Databases{Demo: demo.DB, Real: real.DB, Changes: map[*mongo.Database]*changes.Changes{real.DB: {}}}
	mux := http.NewServeMux()
	labels, err := RegisterWithCaches(t.Context(), mux, db)
	if err != nil {
		t.Fatal(err)
	}
	for _, tc := range []struct{ query, mode, want string }{
		{"", "real", "member"}, {"?lang=hu", "demo", "demo"}, {"?lang=hu&version=v2", "real", ""},
	} {
		r := httptest.NewRequest("GET", "/i18n/bundle"+tc.query, nil)
		r.Header.Set("X-App-Session-Kind", tc.mode)
		r.Header.Set("Accept-Language", "de;q=0.1,hu-HU;q=0.9")
		w := httptest.NewRecorder()
		mux.ServeHTTP(w, r)
		var b service.Bundle
		if w.Code != 200 || w.Header().Get("Cache-Control") != "no-store" || json.Unmarshal(w.Body.Bytes(), &b) != nil || b.Lang != "hu" || b.Version != "v2" || b.Data["label"] != tc.want || (b.Data == nil) != (tc.want == "") {
			t.Fatal(tc, w.Code, b)
		}
	}
	cache := labels[real.DB].Messages(t.Context(), "hu")
	if got := cache.RequestMessage("hu", "fallback"); got == nil || *got != "default" || cache.RequestMessage("hu", "missing") != nil {
		t.Error("wrong translation fallback")
	}
	if len(real.Commands) != 2 || len(demo.Commands) != 2 {
		t.Fatal("repeated catalog reads")
	}
}

func TestCatalogStartupIsAtomicForBothDatabases(t *testing.T) {
	versions := mt.Rows("i18n_bundles", bson.M{"lang": "en"})
	messages := mt.Rows("i18n_messages")
	shared := mt.New(t, versions, messages)
	if err := Register(t.Context(), http.NewServeMux(), bootstrap.Databases{Real: shared.DB, Demo: shared.DB}); err != nil || len(shared.Commands) != 2 {
		t.Fatal(err, len(shared.Commands))
	}
	for _, replies := range [][]bson.D{
		{mt.Failure()}, {mt.Rows("i18n_bundles", bson.M{"lang": false})}, {versions, mt.Failure()}, {versions, mt.Rows("i18n_messages", bson.M{"key": false})},
	} {
		bad := mt.New(t, replies...)
		if caches, err := Caches(t.Context(), bootstrap.Databases{Real: bad.DB}); err == nil || caches != nil {
			t.Fatal("invalid catalog accepted")
		}
	}
	real, demo := mt.New(t, versions, messages), mt.New(t, mt.Failure())
	if caches, err := RegisterWithCaches(t.Context(), http.NewServeMux(), bootstrap.Databases{Real: real.DB, Demo: demo.DB}); err == nil || caches != nil {
		t.Fatal("partially initialized catalogs")
	}
}
