package transport

import (
	"context"
	"net/http"

	support "github.com/fssrepository/myscoutee-base/server/go/common/transport"
	"github.com/fssrepository/myscoutee-base/server/go/common/util"
	"github.com/fssrepository/myscoutee-base/server/go/domain/email/api"
)

const BaseURLPath = "/_internal/v1/email/base-url"
const RenderPath = "/_internal/v1/email/render-text"

type Remote struct{ support.Remote }

func (r Remote) BaseURL(ctx context.Context) (string, error) {
	var response struct {
		Resolved bool
		BaseURL  string
	}
	if err := r.Read(ctx, BaseURLPath, "email.base-url", 16384, &response); err != nil {
		return "", err
	}
	if !response.Resolved {
		return "", support.ErrInvalid
	}
	return response.BaseURL, nil
}

func (r Remote) RenderText(ctx context.Context, template string, variables map[string]string) (string, error) {
	if util.Length(template) > 131072 || len(variables) > 256 {
		return "", support.ErrInvalid
	}
	for k, v := range variables {
		if util.Length(k) > 512 || util.Length(v) > 8192 {
			return "", support.ErrInvalid
		}
	}
	var result struct {
		Resolved bool
		Text     *string
	}
	q := map[string]any{"template": template, "variables": variables}
	if err := r.Post(ctx, RenderPath, "email-rendering.read", 262144, 1048576, q, &result); err != nil {
		return "", err
	}
	if !result.Resolved || result.Text == nil {
		return "", support.ErrInvalid
	}
	return *result.Text, nil
}

func LinksEndpoint(owner api.Links) http.HandlerFunc {
	return support.Endpoint(func(r *http.Request) (any, error) {
		value, err := owner.BaseURL(r.Context())
		return map[string]any{"resolved": true, "baseUrl": value}, err
	}, "EMAIL_LINKS_UNAVAILABLE")
}
