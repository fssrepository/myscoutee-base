package api

import (
	"context"

	"github.com/fssrepository/myscoutee-base/server/go/domain/platform/dto"
)

type EmailPurpose string

const (
	Provider    EmailPurpose = "PROVIDER"
	Unsubscribe EmailPurpose = "UNSUBSCRIBE"
)

func (p EmailPurpose) AAD() string {
	switch p {
	case Provider:
		return "operator-email-provider"
	case Unsubscribe:
		return "email-unsubscribe-v1"
	}
	return ""
}

type EmailSecrets interface {
	EncryptEmailSecret(context.Context, EmailPurpose, string) (*dto.EncryptedSecret, error)
	DecryptEmailSecret(context.Context, EmailPurpose, *dto.EncryptedSecret) (*string, error)
}
