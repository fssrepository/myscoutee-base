package controller

import (
	"encoding/json"
	"errors"
	"net/http"

	"go.mongodb.org/mongo-driver/v2/mongo"

	"github.com/fssrepository/myscoutee-base/server/go/common/bootstrap"
	accounts "github.com/fssrepository/myscoutee-base/server/go/domain/accounts/controller"
	account "github.com/fssrepository/myscoutee-base/server/go/domain/accounts/service"
	"github.com/fssrepository/myscoutee-base/server/go/domain/email/service"
	i18n "github.com/fssrepository/myscoutee-base/server/go/domain/localization/service"
	platform "github.com/fssrepository/myscoutee-base/server/go/domain/platform/service"
)

func Register(mux *http.ServeMux, auth *accounts.Auth, db bootstrap.Databases, labels map[*mongo.Database]*i18n.Cache) {
	subscriptions := service.Subscriptions{Secrets: platform.DeploymentSecrets{}}
	registerUnsubscribe(mux, db, labels, subscriptions)
	handle := auth.RequireOperator(func(w http.ResponseWriter, r *http.Request, a account.Accounts, p *account.Principal) {
		delivery := service.Delivery{DB: a.DB, Demo: a.Demo, Labels: labels[a.DB], Subscriptions: subscriptions}
		var snapshot any
		var err error
		if r.Method == http.MethodPut {
			var q service.Save
			if json.NewDecoder(http.MaxBytesReader(w, r.Body, 65536)).Decode(&q) != nil {
				w.WriteHeader(400)
				return
			}
			snapshot, err = delivery.Save(r.Context(), q)
		} else {
			snapshot, err = delivery.Snapshot(r.Context())
		}
		switch {
		case errors.Is(err, service.ErrInvalid):
			w.WriteHeader(400)
		case errors.Is(err, service.ErrChanged):
			w.WriteHeader(409)
		case err != nil:
			w.WriteHeader(500)
		default:
			bootstrap.JSON(w, 200, snapshot)
		}
	})
	mux.HandleFunc("GET /operator/email-configuration", handle)
	mux.HandleFunc("PUT /operator/email-configuration", handle)
}
