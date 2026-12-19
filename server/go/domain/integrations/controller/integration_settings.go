package controller

import (
	"context"
	"encoding/json"
	chatcontroller "github.com/fssrepository/myscoutee-base/server/go/domain/chat/controller"
	"github.com/fssrepository/myscoutee-base/server/go/domain/integrations/config"
	"io"
	"net/http"
	"strings"

	"github.com/fssrepository/myscoutee-base/server/go/common/bootstrap"
	"github.com/fssrepository/myscoutee-base/server/go/common/util"
	accounts "github.com/fssrepository/myscoutee-base/server/go/domain/accounts/controller"
	account "github.com/fssrepository/myscoutee-base/server/go/domain/accounts/service"
	"github.com/fssrepository/myscoutee-base/server/go/domain/integrations/dto"
	"github.com/fssrepository/myscoutee-base/server/go/domain/integrations/service"
	"go.mongodb.org/mongo-driver/v2/bson"
	"go.mongodb.org/mongo-driver/v2/mongo"
)

type Config struct {
	Product         func(Bind)
	Webhook         *Watch
	EventOwnership  service.EventOwnership
	Capabilities    ProductCapabilities
	AdminStatistics AdminStatistics
	Summaries       func(context.Context, *mongo.Database, string) (bson.M, bson.M, error)
	Workspace       service.Workspace
	DisableWebhooks func(context.Context, *mongo.Database, string) error
}

func (c Config) Register(mux *http.ServeMux, auth *accounts.Auth, chats chatcontroller.ChatState) {
	c.registerAPI(mux, auth, chats)
	registerOAuth(mux, auth)
	for path, scope := range map[string]string{"/integrations": service.API, "/admin/client-api": service.Admin, "/integrations/mcp": service.MCP} {
		settings := auth.Require(func(w http.ResponseWriter, r *http.Request, a account.Accounts, p *account.Principal) {
			if scope == service.Admin && !config.ActiveAdmin(p.User) {
				w.WriteHeader(403)
				return
			}
			ctx := r.Context()
			tokens := service.Tokens{DB: a.DB, DisableWebhooks: c.DisableWebhooks}
			if r.Method == http.MethodPut {
				var req service.AccessUpdate
				if json.NewDecoder(http.MaxBytesReader(w, r.Body, 65536)).Decode(&req) != nil {
					w.WriteHeader(400)
					return
				}
				if code := tokens.SaveAccess(ctx, p.UserID, scope, req); code != 200 {
					w.WriteHeader(code)
					return
				}
			}
			remote := a.Config.MCPDemoEnabled() == a.Demo
			endpoint, err := service.ResolveEndpoint(ctx, a.DB)
			if err != nil {
				w.WriteHeader(503)
				return
			}
			oauth := service.OAuth{Endpoint: endpoint, Tokens: tokens, ManualRedirects: a.Config.ManualRedirectURIs}
			if r.Method == http.MethodPost {
				if !remote {
					w.WriteHeader(400)
					return
				}
				var req service.Consent
				consent := strings.HasSuffix(r.URL.Path, "/consent")
				var dst any = &req.Authorization
				if consent {
					w.Header().Set("Cache-Control", "no-store")
					dst = &req
				}
				if json.NewDecoder(http.MaxBytesReader(w, r.Body, 65536)).Decode(dst) != nil {
					w.WriteHeader(400)
					return
				}
				result, status := oauth.Authorize(ctx, p.UserID, req, consent, c.Workspace)
				if status != 200 {
					w.WriteHeader(status)
					return
				}
				bootstrap.JSON(w, 200, result)
				return
			}
			view, status := oauth.Settings(ctx, p.UserID, scope, remote)
			if status != 200 {
				w.WriteHeader(status)
				return
			}
			if c.Summaries != nil && scope != service.MCP {
				view["affiliate"], view["participants"] = nil, nil
				if scope == service.API {
					affiliate, participants, err := c.Summaries(ctx, a.DB, p.UserID)
					if err != nil {
						w.WriteHeader(500)
						return
					}
					view["affiliate"], view["participants"] = affiliate, participants
				}
			}
			bootstrap.JSON(w, 200, view)
		})
		mux.HandleFunc("GET "+path+"/settings", settings)
		if scope == service.MCP {
			mux.HandleFunc("POST "+path+"/authorization", settings)
			mux.HandleFunc("POST "+path+"/consent", settings)
		} else {
			mux.HandleFunc("PUT "+path+"/settings", settings)
		}
		endpoint := path + "/tokens"
		if scope == service.MCP {
			endpoint = path + "/clients"
		}
		handler := auth.Require(func(w http.ResponseWriter, r *http.Request, a account.Accounts, p *account.Principal) {
			if scope == service.Admin && !config.ActiveAdmin(p.User) {
				w.WriteHeader(403)
				return
			}
			tokens := service.Tokens{DB: a.DB, DisableWebhooks: c.DisableWebhooks}
			if r.Method == http.MethodDelete {
				w.WriteHeader(tokens.Revoke(r.Context(), p.UserID, r.PathValue("id"), scope))
				return
			}
			decoder := json.NewDecoder(http.MaxBytesReader(w, r.Body, 65536))
			var request *service.TokenRequest
			redirect := ""
			if scope == service.MCP {
				var input struct {
					Name     string `json:"name"`
					Redirect string `json:"redirectUri"`
				}
				if decoder.Decode(&input) != nil || strings.TrimSpace(input.Name) == "" || util.Length(input.Name) > 80 || input.Redirect != "" && !service.RedirectURI(input.Redirect) {
					w.WriteHeader(400)
					return
				}
				redirect = input.Redirect
				request = &service.TokenRequest{Name: input.Name}
			} else {
				err := decoder.Decode(&request)
				if err != nil && err != io.EOF || scope == service.Admin && request == nil {
					w.WriteHeader(400)
					return
				}
				if request == nil {
					request = &service.TokenRequest{}
				}
			}
			token, secret, status := tokens.Create(r.Context(), p.UserID, scope, *request, redirect, "")
			if status != 200 {
				w.WriteHeader(status)
				return
			}
			w.Header().Set("Cache-Control", "no-store")
			view := service.TokenView(token, dto.Write)
			if scope == service.MCP {
				bootstrap.JSON(w, 200, bson.M{"client": bson.M{"token": view, "redirectUri": redirect, "manual": true, "clientId": string(token.ID)}, "secret": secret})
			} else {
				bootstrap.JSON(w, 200, bson.M{"token": view, "value": secret})
			}
		})
		mux.HandleFunc("POST "+endpoint, handler)
		mux.HandleFunc("DELETE "+endpoint+"/{id}", handler)
	}
}
