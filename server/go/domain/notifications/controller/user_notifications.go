package controller

import (
	"context"
	"errors"
	"net/http"
	"strconv"
	"strings"

	"go.mongodb.org/mongo-driver/v2/bson"
	"go.mongodb.org/mongo-driver/v2/mongo"

	"github.com/fssrepository/myscoutee-base/server/go/common/bootstrap"
	"github.com/fssrepository/myscoutee-base/server/go/domain/accounts/api"
	auth "github.com/fssrepository/myscoutee-base/server/go/domain/accounts/controller"
	account "github.com/fssrepository/myscoutee-base/server/go/domain/accounts/service"
	"github.com/fssrepository/myscoutee-base/server/go/domain/notifications/service"
)

func Register(mux *http.ServeMux, authn *auth.Auth, community bool) {
	RegisterWithAccounts(mux, authn, community, nil)
}
func RegisterWithAccounts(mux *http.ServeMux, authn *auth.Auth, community bool, accounts func(bool) api.DeliveryAccounts) {
	bind := func(route string, handler func(service.Inbox, *http.Request) (bson.M, error)) {
		mux.HandleFunc(route, authn.Require(func(w http.ResponseWriter, r *http.Request, a account.Accounts, p *account.Principal) {
			id, _ := p.User["userId"].(string)
			if strings.TrimSpace(id) == "" {
				w.WriteHeader(401)
				return
			}
			pref, _ := p.User["notificationPreferences"].(bson.M)
			inbox := service.Inbox{DB: a.DB, Recipient: id, Muted: pref["muted"] == true, Community: community}
			if accounts != nil {
				inbox.Accounts = accounts(a.Demo)
			}
			response, err := handler(inbox, r)
			switch {
			case errors.Is(err, service.ErrWindow):
				w.WriteHeader(400)
			case errors.Is(err, mongo.ErrNoDocuments):
				w.WriteHeader(404)
			case err != nil:
				w.WriteHeader(503)
			default:
				bootstrap.JSON(w, 200, response)
			}
		}))
	}
	bind("GET /notifications", func(i service.Inbox, r *http.Request) (bson.M, error) {
		q := r.URL.Query()
		w := service.Window{Bucket: q.Get("bucket"), Workspace: q.Get("workspace")}
		if v := q.Get("limit"); v != "" {
			n, err := strconv.Atoi(v)
			if err != nil {
				return nil, service.ErrWindow
			}
			w.Limit = &n
		}
		return i.Page(r.Context(), w, q.Get("cursor"))
	})
	bind("POST /notifications/sync", func(i service.Inbox, r *http.Request) (bson.M, error) {
		var w service.Window
		if bootstrap.DecodeJSON(r.Body, &w) != nil {
			return nil, service.ErrWindow
		}
		return i.Sync(r.Context(), w)
	})
	bind("POST /notifications/{id}/read", func(i service.Inbox, r *http.Request) (bson.M, error) { return i.Read(r.Context(), r.PathValue("id")) })
	bind("PUT /notifications/preferences", func(i service.Inbox, r *http.Request) (bson.M, error) {
		var input struct {
			Muted *bool `json:"muted"`
		}
		if bootstrap.DecodeJSON(r.Body, &input) != nil || input.Muted == nil {
			return nil, service.ErrWindow
		}
		return i.SetMuted(r.Context(), *input.Muted)
	})
}

func StartDelivery(db bootstrap.Databases, registries []*service.NotificationRuleRegistry, authn *auth.Auth, connected func(bool, string, string) bool) {
	service.StartOutboxWorkers(db, registries, authn.Firebase, authn.FirebaseEnabled, connected, removeInvalidDevices, authn.Notifications)
}

func removeInvalidDevices(ctx context.Context, db *mongo.Database, users []string, invalid map[string]bool) (int, int, error) {
	return (account.Devices{DB: db}).RemoveInvalid(ctx, users, invalid)
}
