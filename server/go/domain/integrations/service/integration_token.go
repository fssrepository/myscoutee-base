package service

import (
	"context"
	"crypto/rand"
	"crypto/sha256"
	"encoding/base64"
	"fmt"
	"regexp"
	"strings"
	"sync"
	"time"
	"unicode/utf16"

	store "github.com/fssrepository/myscoutee-base/server/go/common/mongo"
	"github.com/fssrepository/myscoutee-base/server/go/common/util"
	"github.com/fssrepository/myscoutee-base/server/go/domain/integrations/api"
	"github.com/fssrepository/myscoutee-base/server/go/domain/integrations/document"
	"github.com/fssrepository/myscoutee-base/server/go/domain/integrations/dto"
	"github.com/fssrepository/myscoutee-base/server/go/domain/integrations/repository"
	"go.mongodb.org/mongo-driver/v2/bson"
	"go.mongodb.org/mongo-driver/v2/mongo"
	"go.mongodb.org/mongo-driver/v2/mongo/options"
)

const (
	API       = "integration"
	Admin     = "admin-client"
	MCP       = "mcp"
	MaxTokens = 3
	MaxBatch  = 1000
)

type TokenRequest struct {
	Name    string `json:"name"`
	Expires *int32 `json:"expiresInDays"`
}
type Tokens struct {
	DB              *mongo.Database
	DisableWebhooks func(context.Context, *mongo.Database, string) error
}

var issuance sync.Mutex
var clientUUID = regexp.MustCompile("^[a-fA-F0-9]{8}-[a-fA-F0-9]{4}-[a-fA-F0-9]{4}-[a-fA-F0-9]{4}-[a-fA-F0-9]{12}$")

func RandomValue(prefix string) string {
	var raw [32]byte
	rand.Read(raw[:])
	return prefix + base64.RawURLEncoding.EncodeToString(raw[:])
}
func hash(value string) string {
	sum := sha256.Sum256([]byte(value))
	return base64.RawURLEncoding.EncodeToString(sum[:])
}
func shorten(s string, n int) string {
	units := utf16.Encode([]rune(strings.TrimSpace(s)))
	return string(utf16.Decode(units[:min(n, len(units))]))
}
func active(t document.IntegrationToken) bool {
	expires := util.ParseExactInstant(t.ExpiresAtISO)
	return strings.TrimSpace(t.RevokedAtISO) == "" && expires != nil && expires.After(time.Now())
}
func scopeOf(t document.IntegrationToken) string {
	if strings.TrimSpace(t.Scope) == "" {
		return API
	}
	return t.Scope
}
func nullable(s string) any {
	if s == "" {
		return nil
	}
	return s
}

func TokenView(t document.IntegrationToken, mode dto.Mode) bson.M {
	return bson.M{"id": string(t.ID), "name": t.Name, "prefix": t.TokenPrefix, "createdAt": t.CreatedAtISO, "expiresAt": t.ExpiresAtISO,
		"claimedAt": nullable(t.ClaimedAtISO), "claimedAddress": nullable(t.ClaimedAddress), "lastUsedAt": nullable(t.LastUsedAtISO), "accessMode": mode}
}

func (s Tokens) Active(ctx context.Context, owner string) ([]document.IntegrationToken, int) {
	owner = strings.TrimSpace(owner)
	if owner == "" {
		return nil, 401
	}
	tokens, err := repository.OwnerTokens(ctx, s.DB, owner)
	if err != nil {
		return nil, 500
	}
	result := tokens[:0]
	for _, t := range tokens {
		if active(t) {
			result = append(result, t)
		}
	}
	return result, 200
}

// A registered OAuth client has one connection per profile. Its secret is
// discarded by the caller and can never be returned by a settings read.
func (s Tokens) Create(ctx context.Context, owner, scope string, request TokenRequest, redirect, oauthClient string) (document.IntegrationToken, string, int) {
	issuance.Lock()
	defer issuance.Unlock()
	empty := document.IntegrationToken{}
	tokens, status := s.Active(ctx, owner)
	if status != 200 {
		return empty, "", status
	}
	count := 0
	for _, t := range tokens {
		if scopeOf(t) != scope {
			continue
		}
		if scope == MCP && oauthClient != "" && t.OauthClientID == oauthClient {
			return t, "", 200
		}
		count++
	}
	if count >= MaxTokens {
		return empty, "", 409
	}
	days := 90
	if request.Expires != nil {
		days = int(*request.Expires)
	}
	if days < 1 || days > 365 {
		return empty, "", 400
	}
	name := shorten(request.Name, 80)
	if name == "" {
		name = fmt.Sprintf("Integration key %d", count+1)
	}
	value := RandomValue("msc_")
	now := time.Now()
	token := document.IntegrationToken{ID: store.MongoID(util.UUID()), OwnerUserID: strings.TrimSpace(owner), Scope: scope, Name: name, TokenHash: hash(value), TokenPrefix: value[:12],
		CreatedAtISO: util.ISO(now), ExpiresAtISO: util.ISO(now.Add(time.Duration(days) * 24 * time.Hour)), RedirectURI: redirect, OauthClientID: oauthClient}
	if _, err := s.DB.Collection(document.IntegrationTokenCollection).InsertOne(ctx, token); err != nil {
		return empty, "", 500
	}
	return token, value, 200
}

func (s Tokens) Revoke(ctx context.Context, owner, id, scope string) int {
	id = strings.TrimSpace(id)
	if owner == "" {
		return 401
	}
	token, err := repository.OwnerToken(ctx, s.DB, id, owner)
	if err != nil {
		return 500
	}
	if token == nil || scopeOf(*token) != scope {
		return 404
	}
	if strings.TrimSpace(token.RevokedAtISO) == "" {
		_, err = s.DB.Collection(document.IntegrationTokenCollection).UpdateOne(ctx, bson.M{"_id": token.ID, "ownerUserId": owner}, bson.M{"$set": bson.M{"revokedAtIso": util.ISO(time.Now())}})
		if err != nil {
			return 500
		}
	}
	if s.DisableWebhooks != nil && s.DisableWebhooks(ctx, s.DB, id) != nil {
		return 500
	}
	if scope == MCP && (repository.Authorizations{DB: s.DB}).RevokeClient(ctx, id) != nil {
		return 500
	}
	return 200
}

func (s Tokens) Authenticate(ctx context.Context, secret, client, address, scope string) (*api.IntegrationClientIdentity, error) {
	secret, client = strings.TrimSpace(secret), strings.ToLower(strings.TrimSpace(client))
	if !strings.HasPrefix(secret, "msc_") || !clientUUID.MatchString(client) {
		return nil, nil
	}
	now := util.ISO(time.Now())
	clientHash := hash(client)
	var scopes any = scope
	if scope == API {
		scopes = bson.M{"$in": bson.A{nil, "", API}}
	}
	filter := bson.M{"tokenHash": hash(secret), "revokedAtIso": bson.M{"$in": bson.A{nil, ""}}, "expiresAtIso": bson.M{"$gt": now},
		"claimedClientIdHash": bson.M{"$in": bson.A{nil, "", clientHash}}, "scope": scopes}
	change := bson.M{"$set": bson.M{"claimedClientIdHash": clientHash, "lastUsedAtIso": now}}
	c := s.DB.Collection(document.IntegrationTokenCollection)
	t, err := store.One[document.IntegrationToken](c.FindOneAndUpdate(ctx, filter, change, options.FindOneAndUpdate().SetReturnDocument(options.After)))
	if err != nil || t == nil || !active(*t) || scopeOf(*t) != scope {
		return nil, err
	}
	if strings.TrimSpace(t.ClaimedAtISO) == "" {
		_, err = c.UpdateOne(ctx, bson.M{"_id": t.ID, "claimedAtIso": bson.M{"$in": bson.A{nil, ""}}}, bson.M{"$set": bson.M{"claimedAtIso": now, "claimedAddress": nullable(shorten(address, 64))}})
		if err != nil {
			return nil, err
		}
	}
	return &api.IntegrationClientIdentity{OwnerUserID: strings.TrimSpace(t.OwnerUserID), TokenID: string(t.ID), ClientID: client, Scope: scope, AccessMode: dto.Write}, nil
}

func (s Tokens) WebhookActive(ctx context.Context, owner, token string) (bool, error) {
	key, err := repository.OwnerToken(ctx, s.DB, token, owner)
	if err != nil || key == nil || !active(*key) {
		return false, err
	}
	p, err := loadProfile(ctx, s.DB, owner)
	if err != nil || p == nil {
		return false, err
	}
	return p.Access.Effective(token, scopeOf(*key) == MCP) != dto.Blocked, nil
}
