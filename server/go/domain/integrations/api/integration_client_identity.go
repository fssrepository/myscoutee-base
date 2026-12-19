package api

import "github.com/fssrepository/myscoutee-base/server/go/domain/integrations/dto"

type IntegrationClientIdentity struct {
	OwnerUserID, TokenID, ClientID, Scope, GrantID string
	AccessMode                                     dto.Mode
}
