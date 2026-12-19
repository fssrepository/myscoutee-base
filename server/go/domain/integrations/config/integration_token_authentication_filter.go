package config

import (
	"context"
	"net"
	"net/http"
	"slices"
	"strings"

	accounts "github.com/fssrepository/myscoutee-base/server/go/domain/accounts/controller"
	account "github.com/fssrepository/myscoutee-base/server/go/domain/accounts/service"
	"github.com/fssrepository/myscoutee-base/server/go/domain/chat/mapper"
	chat "github.com/fssrepository/myscoutee-base/server/go/domain/chat/service"
	"github.com/fssrepository/myscoutee-base/server/go/domain/integrations/api"
	"github.com/fssrepository/myscoutee-base/server/go/domain/integrations/dto"
	"github.com/fssrepository/myscoutee-base/server/go/domain/integrations/service"
	"go.mongodb.org/mongo-driver/v2/bson"
	"go.mongodb.org/mongo-driver/v2/mongo"
)

type Client struct {
	*api.IntegrationClientIdentity
	Accounts        account.Accounts
	Profile         bson.M
	Admin, Operator bool
	GroupName       string
}

func Active(row bson.M) bool {
	status, _ := row["status"].(string)
	profile, _ := row["profileStatus"].(string)
	return row != nil && mapper.Text(row, "deletedAtIso") == "" &&
		!slices.Contains([]string{"blocked", "deleted", "inactive"}, strings.ToLower(profile)) &&
		!slices.Contains([]string{"B", "D", "I"}, status)
}
func ActiveAdmin(row bson.M) bool { return Active(row) && chat.IsAdmin(row) }

func clientAddress(r *http.Request, remote string) string {
	ip := net.ParseIP(remote)
	if ip == nil || !(ip.IsLoopback() || ip.IsUnspecified() || ip.To4() != nil && ip.IsPrivate()) {
		return remote
	}
	first, _, _ := strings.Cut(r.Header.Get("X-Forwarded-For"), ",")
	for _, s := range []string{first, r.Header.Get("X-Real-IP")} {
		addr := strings.TrimSpace(s)
		if net.ParseIP(addr) != nil {
			return addr
		}
	}
	return remote
}

// Use the profile that owns the credential, regardless of the interactive session.
func Authenticate(auth *accounts.Auth, r *http.Request, workspace service.Workspace, admin bool) (*Client, int) {
	raw, ok := strings.CutPrefix(r.Header.Get("Authorization"), "Bearer ")
	if !ok {
		return nil, 401
	}
	raw = strings.TrimSpace(raw)
	a := auth.Select(r)
	ctx := r.Context()
	var id *api.IntegrationClientIdentity
	var err error
	if !admin && strings.HasPrefix(raw, "mca_") {
		a = auth.MCPRealm()
		endpoint, e := service.ResolveEndpoint(ctx, a.DB)
		if e != nil {
			return nil, 503
		}
		oauth := service.OAuth{Endpoint: endpoint, Tokens: service.Tokens{DB: a.DB}}
		id, err = oauth.Bearer(ctx, raw)
	} else {
		direct, _, _ := net.SplitHostPort(r.RemoteAddr)
		scope := service.Admin
		if !admin {
			scope = service.API
			direct = clientAddress(r, direct)
		}
		id, err = (service.Tokens{DB: a.DB}).Authenticate(ctx, raw, r.Header.Get("X-MyScoutee-Client-Id"), direct, scope)
	}
	if err != nil {
		return nil, 500
	}
	if id == nil || id.OwnerUserID == "" {
		return nil, 401
	}
	return LoadClient(ctx, a, id, workspace, admin)
}

func LoadClient(ctx context.Context, a account.Accounts, id *api.IntegrationClientIdentity, workspace service.Workspace, admin bool) (*Client, int) {
	var row bson.M
	err := a.DB.Collection("users").FindOne(ctx, bson.M{"userId": id.OwnerUserID}).Decode(&row)
	if err != nil && err != mongo.ErrNoDocuments {
		return nil, 500
	}
	if admin && !ActiveAdmin(row) {
		return nil, 403
	}
	if !Active(row) {
		return nil, 401
	}
	var access dto.IntegrationAccess
	if value := row["integrationAccess"]; value != nil {
		bytes, e := bson.Marshal(value)
		if e != nil || bson.Unmarshal(bytes, &access) != nil {
			return nil, 403
		}
	}
	id.AccessMode = service.NormalizeAccess(access).Effective(id.TokenID, id.Scope == service.MCP)
	if id.AccessMode == dto.Blocked {
		return nil, 403
	}
	client := &Client{IntegrationClientIdentity: id, Accounts: a, Profile: row}
	if admin {
		return client, 200
	}
	group, owner := mapper.Text(row, "workspaceGroupId"), mapper.Text(row, "accountUserId")
	if group != "" {
		if workspace == nil {
			return nil, 403
		}
		var status int
		client.GroupName, status = workspace(ctx, a.DB, id.OwnerUserID, owner, group)
		if status != 200 {
			return nil, status
		}
	}
	if group == "" && owner == "" {
		email := mapper.Text(row, "email")
		client.Admin = a.Settings.IsAdminEmail(email)
		client.Operator = row["operator"] == true || a.Config.IsOperator(email)
	}
	return client, 200
}

func (c *Client) PersonalRead() bool { return !c.Admin && !c.Operator && c.AccessMode.AllowsRead() }
