package transport

import (
	"context"
	"net/http"
	"strings"

	support "github.com/fssrepository/myscoutee-base/server/go/common/transport"
	"github.com/fssrepository/myscoutee-base/server/go/common/util"
	"github.com/fssrepository/myscoutee-base/server/go/domain/platform/api"
	"github.com/fssrepository/myscoutee-base/server/go/domain/platform/dto"
)

const (
	Root       = "/_internal/v1/platform/"
	Emails     = Root + "administrators/emails"
	Classify   = Root + "administrators/classify"
	Auth       = Root + "authentication-mode/firebase-enabled"
	Branding   = Root + "branding"
	Recipients = Root + "operator-notification-recipients"
	Encrypt    = Root + "email-secrets/encrypt"
	Decrypt    = Root + "email-secrets/decrypt"
	Scope      = Root + "job-audience/workspaces"
	User       = Root + "job-audience/user"
	Target     = Root + "job-audience/target"
	Users      = Root + "job-audience/users"
)

type JobContext struct {
	Active  *bool   `json:"active"`
	GroupID *string `json:"groupId,omitempty"`
}

func (j JobContext) Valid() bool {
	return j.Active != nil && (j.GroupID == nil || *j.Active && util.Length(*j.GroupID) <= 512)
}

func ValidIDs(ids []string) bool {
	if ids == nil || len(ids) > 4096 {
		return false
	}
	for _, s := range ids {
		if util.Length(s) > 512 {
			return false
		}
	}
	return true
}

type Remote struct{ support.Remote }

func (r Remote) AdminEmails(ctx context.Context) ([]string, error) {
	var emails []*string
	if err := r.Read(ctx, Emails, "platform.admin-emails", 1<<20, &emails); err != nil {
		return nil, err
	}
	result := []string{}
	for _, p := range emails {
		if p == nil {
			return nil, support.ErrInvalid
		}
		result = append(result, *p)
	}
	return result, nil
}

func (r Remote) AdminEmailsAmong(ctx context.Context, emails []string) (map[string]bool, error) {
	if emails == nil || len(emails) > 4096 {
		return nil, support.ErrInvalid
	}
	requested := map[string]bool{}
	for _, v := range emails {
		if util.Length(v) > 320 {
			return nil, support.ErrInvalid
		}
		requested[v] = true
	}
	result := map[string]bool{}
	if len(emails) == 0 {
		return result, nil
	}
	var values []*string
	if err := r.Post(ctx, Classify, "platform.admin-classification", 2<<20, 1<<20, map[string]any{"emails": emails}, &values); err != nil {
		return nil, err
	}
	for _, p := range values {
		if p == nil || !requested[*p] {
			return nil, support.ErrInvalid
		}
		result[*p] = true
	}
	return result, nil
}

func (r Remote) IsAdminEmail(ctx context.Context, email string) (bool, error) {
	m, err := r.AdminEmailsAmong(ctx, []string{email})
	return m[email], err
}

func (r Remote) FirebaseEnabled(ctx context.Context) (bool, error) {
	var v bool
	err := r.Read(ctx, Auth, "authentication-mode.read", 16384, &v)
	return v, err
}

func (r Remote) Resolve(ctx context.Context) (api.ResolvedDeploymentBranding, error) {
	var response struct {
		Resolved bool
		Value    *struct {
			ProductName, LogoURL *string
			Revision             int64
		}
	}
	if err := r.Read(ctx, Branding, "deployment-branding.read", 16384, &response); err != nil {
		return api.ResolvedDeploymentBranding{}, err
	}
	v := response.Value
	if !response.Resolved || v == nil || v.ProductName == nil || v.LogoURL == nil {
		return api.ResolvedDeploymentBranding{}, support.ErrInvalid
	}
	return api.ResolvedDeploymentBranding{ProductName: *v.ProductName, LogoURL: *v.LogoURL, Revision: v.Revision}, nil
}

func (r Remote) OperatorRecipients(ctx context.Context) (dto.OperatorNotificationRecipientsDTO, error) {
	var value dto.OperatorNotificationRecipientsDTO
	err := r.Read(ctx, Recipients, "operator-notification-settings.read", 16384, &value)
	if err == nil && value.Users == nil {
		err = support.ErrInvalid
	}
	return value, err
}

func boundedEnvelope(v *dto.EncryptedSecret) bool {
	return v == nil || util.Length(v.Algorithm) <= 64 && util.Length(v.KeyID) <= 256 && util.Length(v.Nonce) <= 128 && util.Length(v.Ciphertext) <= 300000
}

func (r Remote) EncryptEmailSecret(ctx context.Context, purpose api.EmailPurpose, plaintext string) (*dto.EncryptedSecret, error) {
	if purpose.AAD() == "" || strings.TrimSpace(plaintext) == "" || util.Length(plaintext) > 65536 {
		return nil, support.ErrInvalid
	}
	var res struct {
		Resolved bool
		Value    *dto.EncryptedSecret
	}
	if err := r.Post(ctx, Encrypt, "email-secrets.encrypt", 1<<20, 1<<20, map[string]any{"purpose": purpose, "plaintext": plaintext}, &res); err != nil {
		return nil, err
	}
	if !res.Resolved || res.Value == nil || !boundedEnvelope(res.Value) {
		return nil, support.ErrInvalid
	}
	return res.Value, nil
}

func (r Remote) DecryptEmailSecret(ctx context.Context, purpose api.EmailPurpose, env *dto.EncryptedSecret) (*string, error) {
	if purpose.AAD() == "" || !boundedEnvelope(env) {
		return nil, support.ErrInvalid
	}
	var res struct {
		Resolved bool
		Value    *string
	}
	if err := r.Post(ctx, Decrypt, "email-secrets.decrypt", 1<<20, 1<<20, map[string]any{"purpose": purpose, "envelope": env}, &res); err != nil {
		return nil, err
	}
	if !res.Resolved || res.Value != nil && util.Length(*res.Value) > 65536 {
		return nil, support.ErrInvalid
	}
	return res.Value, nil
}

func AuthenticationEndpoint(owner func(context.Context) (bool, error)) http.HandlerFunc {
	return support.Endpoint(func(r *http.Request) (any, error) { return owner(r.Context()) }, "AUTHENTICATION_MODE_UNAVAILABLE")
}

func BrandingEndpoint(owner func(context.Context) (api.ResolvedDeploymentBranding, error)) http.HandlerFunc {
	return support.Endpoint(func(r *http.Request) (any, error) {
		v, err := owner(r.Context())
		return map[string]any{"resolved": true, "value": v}, err
	}, "BRANDING_UNAVAILABLE")
}

func RecipientsEndpoint(owner func(context.Context) (dto.OperatorNotificationRecipientsDTO, error)) http.HandlerFunc {
	return support.Endpoint(func(r *http.Request) (any, error) { return owner(r.Context()) }, "OPERATOR_NOTIFICATION_SETTINGS_UNAVAILABLE")
}
