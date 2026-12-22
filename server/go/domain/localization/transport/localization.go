package transport

import (
	"context"
	"net/http"
	"net/url"

	"github.com/fssrepository/myscoutee-base/server/go/common/bootstrap"
	support "github.com/fssrepository/myscoutee-base/server/go/common/transport"
	"github.com/fssrepository/myscoutee-base/server/go/common/util"
	"github.com/fssrepository/myscoutee-base/server/go/domain/localization/dto"
	"github.com/fssrepository/myscoutee-base/server/go/domain/localization/service"
	"go.mongodb.org/mongo-driver/v2/mongo"
)

const Path = "/_internal/v1/localization/bundle"

type Remote struct{ support.Remote }

func (r Remote) Bundle(ctx context.Context, lang, accept, version string) (dto.I18nBundleResponseDTO, error) {
	q := url.Values{"lang": {lang}, "acceptLanguage": {accept}, "version": {version}}
	var data struct {
		Lang, Version *string
		Data          map[string]string
	}
	err := r.Read(ctx, Path+"?"+q.Encode(), "localization.bundle", 2<<20, &data)
	if err != nil {
		return dto.I18nBundleResponseDTO{}, err
	}
	if data.Lang == nil || data.Version == nil {
		return dto.I18nBundleResponseDTO{}, support.ErrInvalid
	}
	return dto.I18nBundleResponseDTO{Lang: *data.Lang, Version: *data.Version, Data: data.Data}, nil
}

type Owner func(context.Context, string, string, string) (dto.I18nBundleResponseDTO, error)

func Endpoint(owner Owner) http.HandlerFunc {
	return support.Endpoint(func(r *http.Request) (any, error) {
		q := r.URL.Query()
		lang, accept, v := q.Get("lang"), q.Get("acceptLanguage"), q.Get("version")
		if util.Length(lang) > 32 || util.Length(accept) > 512 || util.Length(v) > 128 {
			return nil, support.ErrInvalid
		}
		return owner(r.Context(), lang, accept, v)
	}, "LOCALIZATION_UNAVAILABLE")
}

var Localization = support.Binding{Name: "localization", Credential: "READ_TOKEN"}

func Register(mux *http.ServeMux, db bootstrap.Databases, caches map[*mongo.Database]*service.Cache) error {
	handler, err := Localization.Protect(Endpoint(func(ctx context.Context, lang, accept, version string) (dto.I18nBundleResponseDTO, error) {
		principal, ok := support.Verified(ctx)
		if !ok || !principal.Mode.Valid() {
			return dto.I18nBundleResponseDTO{}, support.ErrInvalid
		}
		database := db.Real
		if principal.Mode == support.Demo {
			database = db.Demo
		}
		return dto.I18nBundleResponseDTO(caches[database].Bundle(lang, accept, version)), nil
	}))
	if err == nil {
		mux.Handle("GET "+Path, handler)
	}
	return err
}
func Caches(db bootstrap.Databases) (map[*mongo.Database]*service.Cache, error) {
	client, err := Localization.Client()
	if err != nil {
		return nil, err
	}
	labels := map[*mongo.Database]*service.Cache{}
	for _, database := range []*mongo.Database{db.Real, db.Demo} {
		remote := Remote{client.For(database != db.Real)}
		labels[database] = service.Consumer(func(ctx context.Context, lang, accept, version string) (service.Bundle, error) {
			b, err := remote.Bundle(ctx, lang, accept, version)
			return service.Bundle(b), err
		})
	}
	return labels, nil
}
