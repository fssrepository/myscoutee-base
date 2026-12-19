package api

import "github.com/fssrepository/myscoutee-base/server/go/domain/accounts/dto"

type AuthenticatedActor struct {
	UserID, Email     string
	Authorities       []string
	Identity          *dto.ProfileIdentityDTO
	AccountCredential bool
}
