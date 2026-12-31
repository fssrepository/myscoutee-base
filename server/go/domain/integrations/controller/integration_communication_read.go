package controller

import (
	"errors"
	"net/http"
	"strconv"

	"github.com/fssrepository/myscoutee-base/server/go/common/bootstrap"
	accounts "github.com/fssrepository/myscoutee-base/server/go/domain/accounts/controller"
	chatcontroller "github.com/fssrepository/myscoutee-base/server/go/domain/chat/controller"
	chat "github.com/fssrepository/myscoutee-base/server/go/domain/chat/service"
	"github.com/fssrepository/myscoutee-base/server/go/domain/integrations/config"
	notifications "github.com/fssrepository/myscoutee-base/server/go/domain/notifications/service"
	"go.mongodb.org/mongo-driver/v2/bson"
	"go.mongodb.org/mongo-driver/v2/mongo"
)

type Bind func(string, ClientHandler)
type ClientHandler func(*config.Client, *http.Request) (bson.M, int)

func (c Config) registerAPI(mux *http.ServeMux, auth *accounts.Auth, state chatcontroller.ChatState) {
	bind := func(route string, admin bool, handler ClientHandler) {
		mux.HandleFunc(route, func(w http.ResponseWriter, r *http.Request) {
			w.Header().Set("Cache-Control", "no-store")
			client, status := config.Authenticate(auth, r, c.Workspace, admin)
			if status != 200 {
				w.WriteHeader(status)
				return
			}
			result, status := handler(client, r)
			if status != 200 {
				w.WriteHeader(status)
				return
			}
			bootstrap.JSON(w, status, result)
		})
	}
	if c.Product != nil {
		c.Product(func(route string, handler ClientHandler) { bind(route, false, handler) })
	}
	if c.Webhook != nil {
		bind("POST /integrations/v1/watch", false, c.configureWatch)
	}
	c.registerEvents(bind)
	bind("POST /integrations/v1/connect", false, c.connect)
	bind("GET /admin-client/v1/overview", true, c.adminOverview)
	bind("GET /integrations/v1/query/admin/overview", false, c.adminOverview)

	read := func(path string, paged bool, fn func(*config.Client, *http.Request, int) (bson.M, int)) {
		bind("GET /integrations/v1/"+path, false, func(client *config.Client, r *http.Request) (bson.M, int) {
			if !client.PersonalRead() {
				return nil, 403
			}
			limit := 20
			if paged {
				if value := r.URL.Query().Get("limit"); value != "" {
					n, err := strconv.Atoi(value)
					if err != nil || PageLimit(n) != nil {
						return nil, 400
					}
					limit = n
				}
			}
			return fn(client, r, limit)
		})
	}
	chats := func(client *config.Client) chat.Chats {
		a := client.Accounts
		return state.Chats(a.DB, a.Demo, a.Config.FirebaseEnabled(), client.Profile)
	}
	read("chats", true, func(client *config.Client, r *http.Request, limit int) (bson.M, int) {
		q := r.URL.Query()
		return chats(client).Page(r.Context(), chat.PageQuery{Filter: q.Get("context"), Sort: "recent", Cursor: q.Get("cursor"), Limit: int64(limit)})
	})
	read("chats/{id}", false, func(client *config.Client, r *http.Request, _ int) (bson.M, int) {
		return chats(client).ByID(r.Context(), r.PathValue("id"))
	})
	read("chats/{id}/messages", true, func(client *config.Client, r *http.Request, limit int) (bson.M, int) {
		return chats(client).Messages(r.Context(), r.PathValue("id"), r.URL.Query().Get("cursor"), "", int64(limit), false)
	})
	read("notifications", true, func(client *config.Client, r *http.Request, limit int) (bson.M, int) {
		q := r.URL.Query()
		pref, _ := client.Profile["notificationPreferences"].(bson.M)
		inbox := notifications.Inbox{DB: client.Accounts.DB, Recipient: client.OwnerUserID, Muted: pref["muted"] == true, Community: c.Workspace != nil}
		return notificationPage(inbox.Page(r.Context(), notifications.Window{Bucket: q.Get("bucket"), Limit: &limit}, q.Get("cursor")))
	})
}
func (c Config) configureWatch(client *config.Client, r *http.Request) (bson.M, int) {
	if client.Admin || client.Operator {
		return nil, 403
	}
	return c.Webhook.Configure(r.Context(), client.Accounts.DB, client.IntegrationClientIdentity, r.Body)
}

func notificationPage(out bson.M, err error) (bson.M, int) {
	switch {
	case errors.Is(err, notifications.ErrWindow):
		return nil, 400
	case errors.Is(err, mongo.ErrNoDocuments):
		return nil, 404
	case err != nil:
		return nil, 503
	}
	return out, 200
}
