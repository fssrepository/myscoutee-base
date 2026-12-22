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
