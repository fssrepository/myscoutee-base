package transport

import (
	"context"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"

	"github.com/fssrepository/myscoutee-base/server/go/common/bootstrap"
	support "github.com/fssrepository/myscoutee-base/server/go/common/transport"
	"github.com/fssrepository/myscoutee-base/server/go/domain/localization/dto"
	"github.com/fssrepository/myscoutee-base/server/go/domain/localization/service"
	mt "github.com/fssrepository/myscoutee-base/server/go/internal/mongotest"
	"github.com/fssrepository/myscoutee-base/server/go/internal/testhttp"
	"go.mongodb.org/mongo-driver/v2/bson"
	"go.mongodb.org/mongo-driver/v2/mongo"
)

func TestConsumerUsesOwnerModeVersionAndFallback(t *testing.T) {
	t.Setenv("MYSCOUTEE_REMOTE_LOCALIZATION_READ_TOKEN", strings.Repeat("x", 43))
	t.Setenv("MYSCOUTEE_REMOTE_LOCALIZATION_ALLOW_INSECURE_HTTP", "true")
	owner, err := Localization.Protect(Endpoint(func(ctx context.Context, lang, accept, version string) (dto.I18nBundleResponseDTO, error) {
		p, _ := support.Verified(ctx)
		if accept == "unavailable" {
			return dto.I18nBundleResponseDTO{}, support.ErrInvalid
		}
		data := map[string]string{"label": string(p.Mode) + accept}
		if accept == "en" {
			data["fallback"] = "english"
		}
		if version == "1" {
			data = nil
		}
		return dto.I18nBundleResponseDTO{Lang: accept, Version: "1", Data: data}, nil
	}))
	if err != nil {
		t.Fatal(err)
	}
	mux := http.NewServeMux()
	mux.Handle("GET "+Path, owner)
	server := httptest.NewServer(mux)
	defer server.Close()
	t.Setenv("MYSCOUTEE_REMOTE_LOCALIZATION_URL", server.URL)
	db := bootstrap.Databases{Real: &mongo.Database{}, Demo: &mongo.Database{}}
	labels, err := Caches(db)
	if err != nil {
		t.Fatal(err)
	}
	for _, entry := range []struct {
		db         *mongo.Database
		lang, want string
	}{{db.Real, "en", "REALen"}, {db.Real, "hu", "REALhu"}, {db.Real, "hu", "REALhu"}, {db.Demo, "hu", "DEMOhu"}} {
		selected, err := labels[entry.db].Resolve(t.Context(), entry.lang)
		if err != nil {
			t.Fatal(err)
		}
		if v, _ := selected.Message(entry.lang, "label"); v != entry.want {
			t.Fatalf("got %q want %q", v, entry.want)
		}
		if v, _ := selected.Message(entry.lang, "fallback"); v != "english" {
			t.Fatalf("missing fallback %q", v)
		}
	}
	if _, err := labels[db.Demo].Resolve(t.Context(), "unavailable"); err == nil {
		t.Fatal("owner failure was hidden")
	}
}

func TestLocalizationValidationAndDatabaseSelection(t *testing.T) {
	ctx := t.Context()
	token := strings.Repeat("x", 43)
	t.Setenv("MYSCOUTEE_REMOTE_LOCALIZATION_URL", "https://owner.test")
	t.Setenv("MYSCOUTEE_REMOTE_LOCALIZATION_READ_TOKEN", "")
	mux := http.NewServeMux()
	db := bootstrap.Databases{}
	if _, err := Caches(db); err == nil || Register(mux, db, nil) == nil {
		t.Fatal("accepted missing credentials")
	}
	t.Setenv("MYSCOUTEE_REMOTE_LOCALIZATION_READ_TOKEN", token)
	client, err := Localization.Client()
	if err != nil {
		t.Fatal(err)
	}
	defer client.Close()
	for _, body := range []string{"{}", `{"lang":"en"}`} {
		r := Remote{client.WithTransport(testhttp.Transport(func(*http.Request) (*http.Response, error) { return testhttp.JSON(200, body), nil })).For(true)}
		if _, err := r.Bundle(ctx, "en", "", ""); err != support.ErrInvalid {
			t.Fatal(err)
		}
	}
	labels := map[*mongo.Database]*service.Cache{}
	for key, ptr := range map[string]**mongo.Database{"REAL": &db.Real, "DEMO": &db.Demo} {
		f := mt.New(t, mt.Rows("i18n_bundles", bson.M{"lang": "en", "version": key}), mt.Rows("i18n_messages"))
		*ptr = f.DB
		cache, err := service.Start(ctx, f.DB, nil)
		if err != nil {
			t.Fatal(err)
		}
		labels[f.DB] = cache
	}
	if err := Register(mux, db, labels); err != nil {
		t.Fatal(err)
	}
	for _, mode := range []string{"REAL", "DEMO"} {
		for key, n := range map[string]int{"lang": 33, "version": 129, "acceptLanguage": 513, "other": 0} {
			r := httptest.NewRequest("GET", Path+"?"+key+"="+strings.Repeat("x", n), nil)
			r.Header.Set("Authorization", "Bearer "+token)
			r.Header.Set(support.ModeHeader, mode)
			w := httptest.NewRecorder()
			mux.ServeHTTP(w, r)
			if n == 0 && (w.Code != 200 || !strings.Contains(w.Body.String(), mode)) || n != 0 && w.Code != 400 {
				t.Fatal(mode, key, w.Code, w.Body)
			}
		}
	}
}
