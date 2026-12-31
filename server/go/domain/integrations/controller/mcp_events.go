package controller

import (
	"context"
	"errors"
	"net/http"
	"os"
	"strconv"

	"github.com/fssrepository/myscoutee-base/server/go/common/bootstrap"
	account "github.com/fssrepository/myscoutee-base/server/go/domain/accounts/service"
	"github.com/fssrepository/myscoutee-base/server/go/domain/chat/mapper"
	"github.com/fssrepository/myscoutee-base/server/go/domain/integrations/api"
	"github.com/fssrepository/myscoutee-base/server/go/domain/integrations/config"
	"github.com/fssrepository/myscoutee-base/server/go/domain/integrations/dto"
	"github.com/fssrepository/myscoutee-base/server/go/domain/integrations/service"
	"go.mongodb.org/mongo-driver/v2/bson"
)

func (c Config) eventAudience(client *config.Client) service.EventAudience {
	return service.EventAudience{Product: c.EventOwnership != nil, Admin: client.Admin, Operator: client.Operator, Group: mapper.Text(client.Profile, "workspaceGroupId") != ""}
}

var callbacks = configuredCallbacks()

func configuredCallbacks() *service.Callbacks {
	read := func(name string, fallback int) int {
		n, err := strconv.Atoi(os.Getenv("INTEGRATION_EVENTS_" + name))
		if err != nil {
			return fallback
		}
		return n
	}
	return service.NewCallbacks(read("REQUESTS_PER_SECOND", 4), read("BURST", 4), read("MAX_CONCURRENT", 8))
}

func (c Config) eventAccess(ctx context.Context, a account.Accounts, client *api.IntegrationClientIdentity) (service.EventAudience, int) {
	endpoint, err := service.ResolveEndpoint(ctx, a.DB)
	if err != nil {
		return service.EventAudience{}, 503
	}
	oauth := service.OAuth{Endpoint: endpoint, Tokens: service.Tokens{DB: a.DB}}
	ok, err := oauth.ActiveGrant(ctx, client.GrantID, client.OwnerUserID, client.TokenID, client.ClientID)
	if err != nil {
		return service.EventAudience{}, 503
	}
	if !ok {
		return service.EventAudience{}, 403
	}
	id := *client
	fresh, status := config.LoadClient(ctx, a, &id, c.Workspace, false)
	if status != 200 {
		return service.EventAudience{}, status
	}
	if fresh.AccessMode != dto.Full {
		return service.EventAudience{}, 403
	}
	return c.eventAudience(fresh), 200
}

func (c Config) registerEvents(bind func(string, bool, ClientHandler)) {
	handler := func(subscribe bool) ClientHandler {
		return func(client *config.Client, r *http.Request) (bson.M, int) {
			if client.Scope != service.MCP || client.GrantID == "" {
				return nil, 403
			}
			audience := c.eventAudience(client)
			if r.Method == http.MethodGet {
				return bson.M{"result": audience.Catalog(client.AccessMode)}, 200
			}
			var input dto.Request
			if bootstrap.DecodeJSON(http.MaxBytesReader(nil, r.Body, 65536), &input) != nil {
				return nil, 400
			}
			a := client.Accounts
			events := service.MCPEvents{DB: a.DB, Client: client.IntegrationClientIdentity, Audience: audience, Ownership: c.EventOwnership, Callbacks: callbacks}
			events.Refresh = func(ctx context.Context) (service.EventAudience, bool) {
				audience, status := c.eventAccess(ctx, a, client.IntegrationClientIdentity)
				return audience, status == 200
			}
			var result any = bson.M{}
			var err error
			if subscribe {
				result, err = events.Subscribe(r.Context(), input)
			} else {
				err = events.Unsubscribe(r.Context(), input)
			}
			var protocol *service.ProtocolError
			if errors.As(err, &protocol) {
				return bson.M{"error": protocol}, 200
			}
			if err != nil {
				return nil, 503
			}
			return bson.M{"result": result}, 200
		}
	}
	bind("GET /integrations/v1/mcp/events", false, handler(false))
	bind("POST /integrations/v1/mcp/events/subscribe", false, handler(true))
	bind("POST /integrations/v1/mcp/events/unsubscribe", false, handler(false))
}
