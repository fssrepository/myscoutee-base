package controller

import (
	"net/http"
	"strings"

	"go.mongodb.org/mongo-driver/v2/bson"
	"go.mongodb.org/mongo-driver/v2/mongo/options"

	"github.com/fssrepository/myscoutee-base/server/go/common/bootstrap"
	store "github.com/fssrepository/myscoutee-base/server/go/common/mongo"
	"github.com/fssrepository/myscoutee-base/server/go/domain/accounts/service"
)

func (a *Auth) registerFacebook(mux *http.ServeMux, lifecycle service.Lifecycle) {
	mux.HandleFunc("GET /auth/facebook/data-deletion/status", func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "text/html; charset=utf-8")
		w.Write([]byte(service.FacebookStatusPage(r.URL.Query().Get("code"))))
	})
	mux.HandleFunc("POST /auth/facebook/data-deletion", func(w http.ResponseWriter, r *http.Request) {
		if r.ParseForm() != nil || !r.Form.Has("signed_request") {
			w.WriteHeader(400)
			return
		}
		secret := a.config.FacebookAppSecret
		if strings.TrimSpace(secret) == "" {
			w.WriteHeader(503)
			return
		}
		id := service.FacebookDeletionID(r.Form.Get("signed_request"), secret)
		if id == "" {
			w.WriteHeader(400)
			return
		}
		accounts := a.Select(r)
		row, err := store.One[bson.M](accounts.DB.Collection("users").FindOne(r.Context(), bson.M{"facebookId": id}, options.FindOne().SetProjection(bson.M{"userId": 1})))
		if err != nil {
			w.WriteHeader(503)
			return
		}
		if row != nil {
			user, _ := (*row)["userId"].(string)
			if _, err = lifecycle.ScheduleDeletion(r.Context(), accounts, user, "facebook-data-deletion"); err != nil {
				w.WriteHeader(503)
				return
			}
		}
		bootstrap.JSON(w, 200, service.FacebookConfirmation(id))
	})
}
