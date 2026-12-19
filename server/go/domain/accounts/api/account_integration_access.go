package api

import "context"
import "github.com/fssrepository/myscoutee-base/server/go/domain/integrations/dto"

type AccountIntegrationAccess interface {
	UpdateIntegrationAccess(ctx context.Context, owner string, revision int64, value dto.IntegrationAccess) (int64, error)
}
