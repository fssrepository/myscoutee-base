package controller

import (
	"context"
	"net/http"
	"strings"

	"github.com/fssrepository/myscoutee-base/server/go/common/bootstrap"
	auth "github.com/fssrepository/myscoutee-base/server/go/domain/accounts/controller"
	account "github.com/fssrepository/myscoutee-base/server/go/domain/accounts/service"
	"github.com/fssrepository/myscoutee-base/server/go/domain/chat/dto"
	"github.com/fssrepository/myscoutee-base/server/go/domain/chat/service"
	"go.mongodb.org/mongo-driver/v2/mongo"
)

// RegisterChatAccess keeps the existing response shape for clients with an address book.
func (state ChatState) RegisterChatAccess(mux *http.ServeMux, authn *auth.Auth, contacts func(context.Context, *mongo.Database, string) ([]dto.NavigatorContact, error)) {
	handler := authn.Require(func(w http.ResponseWriter, r *http.Request, a account.Accounts, p *account.Principal) {
		id, _ := p.User["userId"].(string)
		peerID, groupChatID := "", ""
		if r.Method == http.MethodPut {
			var body dto.ContactChatAccessCommand
			if bootstrap.DecodeJSON(r.Body, &body) != nil {
				w.WriteHeader(400)
				return
			}
			chats := state.Chats(a.DB, a.Demo, a.Config.FirebaseEnabled(), p.User)
			target := strings.TrimSpace(r.PathValue("userId"))
			if status := chats.ChangeChatAccess(r.Context(), id, target, body); status != 200 {
				w.WriteHeader(status)
				return
			}
			switch strings.TrimSpace(body.Action) {
			case "approve", "request":
				peerID, groupChatID = target, body.GroupChatID
			}
		}
		result, status := service.ChatAccessSnapshot(r.Context(), a.DB, id, peerID, groupChatID)
		if status != 200 {
			w.WriteHeader(status)
			return
		}
		if contacts != nil {
			rows, err := contacts(r.Context(), a.DB, id)
			if err != nil {
				w.WriteHeader(http.StatusServiceUnavailable)
				return
			}
			result.Contacts = rows
		}
		bootstrap.JSON(w, 200, result)
	})
	mux.HandleFunc("GET /navigator/contacts/blocked", authn.Require(func(w http.ResponseWriter, r *http.Request, a account.Accounts, p *account.Principal) {
		q, ok := pageQuery(r)
		if !ok {
			w.WriteHeader(http.StatusBadRequest)
			return
		}
		result, err := service.BlockedPage(r.Context(), a.DB, p.User, q)
		if err != nil {
			w.WriteHeader(http.StatusServiceUnavailable)
			return
		}
		bootstrap.JSON(w, 200, result)
	}))
	mux.HandleFunc("GET /navigator/chat-access", handler)
	mux.HandleFunc("PUT /navigator/chat-access/{userId}", handler)
}
