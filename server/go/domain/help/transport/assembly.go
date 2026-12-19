package transport

import (
	"context"
	"net/http"

	"github.com/fssrepository/myscoutee-base/server/go/common/bootstrap"
	accounts "github.com/fssrepository/myscoutee-base/server/go/domain/accounts/controller"
	"github.com/fssrepository/myscoutee-base/server/go/domain/accounts/service"
	contracts "github.com/fssrepository/myscoutee-base/server/go/domain/accounts/transport"
	"github.com/fssrepository/myscoutee-base/server/go/domain/help/controller"
)

func Register(ctx context.Context, mux *http.ServeMux, db bootstrap.Databases, documents controller.Config) error {
	identity, err := contracts.AccountConsents.Client()
	if err != nil {
		return err
	}
	auth, err := accounts.NewAuth(ctx, db, nil)
	if err != nil {
		return err
	}
	controller.RegisterConsentRoutes(mux, auth, func(a service.Accounts) controller.Consents {
		return contracts.RemoteConsents{Remote: identity.For(a.Demo)}
	})
	if err := RegisterPrivacy(mux, db); err != nil {
		return err
	}
	return documents.Register(ctx, mux, db)
}
