package api

import (
	"context"

	"github.com/fssrepository/myscoutee-base/server/go/domain/accounts/dto"
)

type SelectedProfile func(context.Context, string) (*dto.ProfileIdentityDTO, error)

func (resolve SelectedProfile) ResolveSelectedUserID(ctx context.Context, requested string) (string, error) {
	identity, err := resolve(ctx, requested)
	if identity == nil || err != nil {
		return "", err
	}
	return identity.UserID, nil
}
