package transport

import (
	"context"
	"net/http"
	"net/url"

	support "github.com/fssrepository/myscoutee-base/server/go/common/transport"
	"github.com/fssrepository/myscoutee-base/server/go/common/util"
	"github.com/fssrepository/myscoutee-base/server/go/domain/localization/dto"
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
