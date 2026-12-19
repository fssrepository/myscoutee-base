package service

import (
	"context"
	store "github.com/fssrepository/myscoutee-base/server/go/common/mongo"
	"github.com/fssrepository/myscoutee-base/server/go/domain/integrations/document"
	"github.com/fssrepository/myscoutee-base/server/go/domain/integrations/dto"
	"go.mongodb.org/mongo-driver/v2/bson"
	"go.mongodb.org/mongo-driver/v2/mongo"
	"go.mongodb.org/mongo-driver/v2/mongo/options"
	"strings"
)

type integrationProfile struct {
	UserID    string                `bson:"userId"`
	AccountID string                `bson:"accountUserId"`
	Name      *string               `bson:"name"`
	Workspace string                `bson:"workspaceGroupId"`
	Access    dto.IntegrationAccess `bson:"integrationAccess"`
}

func accessMode(raw dto.Mode) dto.Mode {
	switch v := dto.Mode(strings.ToLower(string(raw))); v {
	case dto.Read, dto.Write, dto.Full:
		return v
	default:
		return dto.Blocked
	}
}

func NormalizeAccess(a dto.IntegrationAccess) dto.IntegrationAccess {
	a.MCP = accessMode(a.MCP)
	for id, m := range a.Clients {
		a.Clients[id] = accessMode(m)
	}
	return a
}

func loadProfile(ctx context.Context, db *mongo.Database, id string) (*integrationProfile, error) {
	p, err := store.One[integrationProfile](db.Collection("users").FindOne(ctx, bson.M{"userId": id}, options.FindOne().SetProjection(bson.M{"userId": 1, "accountUserId": 1, "name": 1, "workspaceGroupId": 1, "integrationAccess": 1})))
	if p != nil {
		p.Access = NormalizeAccess(p.Access)
		if strings.TrimSpace(p.AccountID) == "" {
			p.AccountID = p.UserID
		}
	}
	return p, err
}

type AccessUpdate struct {
	Revision int64    `json:"accessRevision"`
	MCP      dto.Mode `json:"mcpAccess"`
	Clients  []struct {
		ID   string   `json:"id"`
		Mode dto.Mode `json:"accessMode"`
	} `json:"clients"`
}

func validMode(m dto.Mode) bool {
	return m == dto.Read || m == dto.Write || m == dto.Full || m == dto.Blocked
}

func (s Tokens) SaveAccess(ctx context.Context, owner, scope string, r AccessUpdate) int {
	if r.Revision < 0 || !validMode(r.MCP) || r.Clients == nil || len(r.Clients) > 2*MaxTokens {
		return 400
	}
	p, err := loadProfile(ctx, s.DB, owner)
	if err != nil {
		return 500
	}
	if p == nil {
		return 404
	}
	if p.Access.Revision != r.Revision {
		return 409
	}
	tokens, status := s.Active(ctx, owner)
	if status != 200 {
		return status
	}
	allowed, seen := map[string]bool{}, map[string]bool{}
	next := bson.M{}
	for _, t := range tokens {
		id := string(t.ID)
		allowed[id] = scopeOf(t) == scope || scopeOf(t) == MCP
		next[id] = strings.ToUpper(string(p.Access.Effective(id, false)))
	}
	for _, client := range r.Clients {
		if client.ID == "" || seen[client.ID] || !validMode(client.Mode) {
			return 400
		}
		if !allowed[client.ID] {
			return 409
		}
		next[client.ID] = strings.ToUpper(string(client.Mode))
		seen[client.ID] = true
	}
	filter := bson.M{"userId": owner, "integrationAccess.revision": r.Revision}
	if r.Revision == 0 {
		filter = bson.M{"userId": owner, "$or": bson.A{bson.M{"integrationAccess.revision": 0}, bson.M{"integrationAccess": nil}}}
	}
	// Spring Data stores enum names. The API uses the lower-case JSON values.
	value := bson.M{"revision": r.Revision + 1, "mcp": strings.ToUpper(string(r.MCP)), "clients": next}
	result, err := s.DB.Collection("users").UpdateOne(ctx, filter, bson.M{"$set": bson.M{"integrationAccess": value}})
	if err != nil {
		return 500
	}
	if result.ModifiedCount != 1 {
		return 409
	}
	return 200
}

func mcpClient(t document.IntegrationToken, access dto.IntegrationAccess) bson.M {
	id := string(t.ID)
	client := t.OauthClientID
	if client == "" {
		client = id
	}
	return bson.M{"clientId": client, "manual": t.OauthClientID == "", "redirectUri": t.RedirectURI, "token": TokenView(t, access.Effective(id, false))}
}
func (s OAuth) Settings(ctx context.Context, owner, scope string, remote bool) (bson.M, int) {
	p, err := loadProfile(ctx, s.DB, owner)
	if err != nil {
		return nil, 500
	}
	if p == nil {
		return nil, 404
	}
	tokens, status := s.Active(ctx, owner)
	if status != 200 {
		return nil, status
	}
	keys, clients := []bson.M{}, []bson.M{}
	for _, t := range tokens {
		if scopeOf(t) == MCP {
			clients = append(clients, mcpClient(t, p.Access))
		} else if scopeOf(t) == scope {
			keys = append(keys, TokenView(t, p.Access.Effective(string(t.ID), false)))
		}
	}
	mcp := bson.M{"resource": s.Resource(), "maxClients": MaxTokens, "remoteEnabled": remote, "clients": clients, "accessMode": p.Access.MCP}
	if scope == MCP {
		return mcp, 200
	}
	base := s.BaseURL
	if scope == Admin {
		base = "/api/admin-client/v1"
	}
	return bson.M{"baseUrl": base, "maxActiveTokens": MaxTokens, "maxBatchSize": MaxBatch, "tokens": keys, "mcp": mcp, "accessRevision": p.Access.Revision}, 200
}
