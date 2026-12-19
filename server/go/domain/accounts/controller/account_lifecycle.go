package controller

import (
	"encoding/json"
	"io"
	"net/http"
	"strings"

	"go.mongodb.org/mongo-driver/v2/bson"

	"github.com/fssrepository/myscoutee-base/server/go/common/bootstrap"
	"github.com/fssrepository/myscoutee-base/server/go/domain/accounts/service"
)

func (a *Auth) RegisterLifecycle(mux *http.ServeMux, observer *service.StatusObserver) {
	service.WatchProfileStatus(a.db, observer)
	lifecycle := service.Lifecycle{Redis: a.db.Redis, Observer: observer}
	a.registerFacebook(mux, lifecycle)
	mux.HandleFunc("POST /auth/me/delete", a.Require(func(w http.ResponseWriter, r *http.Request, accounts service.Accounts, p *service.Principal) {
		var request struct {
			UserID string `json:"userId"`
		}
		if err := json.NewDecoder(r.Body).Decode(&request); err != nil && err != io.EOF {
			w.WriteHeader(400)
			return
		}
		id, _ := p.User["userId"].(string)
		var submitted bool
		if id != "" {
			subject := strings.TrimSpace(request.UserID)
			if subject != "" && subject != id && !accounts.Demo && !accounts.Config.MemberFallback() {
				w.WriteHeader(403)
				return
			}
			if status := profilePermission(r, accounts, p, id, "user.profile.delete"); status != 0 {
				w.WriteHeader(status)
				return
			}
			ok, err := lifecycle.ScheduleDeletion(r.Context(), accounts, id, "status:D")
			if err != nil {
				w.WriteHeader(503)
				return
			}
			submitted = ok
		}
		var message *string
		if !submitted {
			message = a.RequestMessage(accounts.DB, r, "account.delete.error")
		}
		bootstrap.JSON(w, 200, bson.M{"submitted": submitted, "message": message})
	}))
}
