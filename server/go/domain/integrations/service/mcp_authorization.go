package service

import (
	"context"
	"github.com/fssrepository/myscoutee-base/server/go/domain/integrations/api"
	"github.com/fssrepository/myscoutee-base/server/go/domain/integrations/dto"
	"net/url"
	"regexp"
	"slices"
	"strings"
	"sync"
	"time"

	store "github.com/fssrepository/myscoutee-base/server/go/common/mongo"
	"github.com/fssrepository/myscoutee-base/server/go/common/util"
	"github.com/fssrepository/myscoutee-base/server/go/domain/integrations/document"
	"github.com/fssrepository/myscoutee-base/server/go/domain/integrations/repository"
	"go.mongodb.org/mongo-driver/v2/bson"
	"go.mongodb.org/mongo-driver/v2/mongo"
)

const MCPScope = "myscoutee:api"

var registration sync.Mutex

func RedirectURI(raw string) bool {
	if util.Length(raw) > 2048 || strings.ContainsAny(raw, "#* \\") {
		return false
	}
	u, err := url.Parse(raw)
	if err != nil || u.Hostname() == "" || u.User != nil {
		return false
	}
	return strings.HasPrefix(raw, "https://") || strings.HasPrefix(raw, "http://") && slices.Contains([]string{"localhost", "127.0.0.1", "::1"}, u.Hostname())
}

type Registration struct {
	Name          string   `json:"client_name"`
	Redirects     []string `json:"redirect_uris"`
	AuthMethod    *string  `json:"token_endpoint_auth_method"`
	GrantTypes    []string `json:"grant_types"`
	ResponseTypes []string `json:"response_types"`
	Scope         *string  `json:"scope"`
}

func (r Registration) valid() bool {
	if strings.TrimSpace(r.Name) == "" || util.Length(r.Name) > 80 || len(r.Redirects) == 0 || len(r.Redirects) > 5 ||
		r.AuthMethod != nil && *r.AuthMethod != "none" || r.Scope != nil && *r.Scope != MCPScope ||
		r.ResponseTypes != nil && !slices.Equal(r.ResponseTypes, []string{"code"}) {
		return false
	}
	if r.GrantTypes == nil {
		return true
	}
	for _, grant := range r.GrantTypes {
		if grant != "authorization_code" && grant != "refresh_token" {
			return false
		}
	}
	return slices.Contains(r.GrantTypes, "authorization_code")
}

func (r Registration) Register(ctx context.Context, db *mongo.Database) (bson.M, int) {
	if !r.valid() {
		return bson.M{"error": "invalid_client_metadata"}, 400
	}
	redirects := []string{}
	for _, uri := range r.Redirects {
		if !RedirectURI(uri) {
			return bson.M{"error": "invalid_request"}, 400
		}
		if !slices.Contains(redirects, uri) {
			redirects = append(redirects, uri)
		}
	}
	registration.Lock()
	defer registration.Unlock()
	c := db.Collection(document.MCPOAuthClientCollection)
	count, err := repository.ClientsSince(ctx, db, time.Now().Add(-time.Minute))
	if err != nil {
		return nil, 500
	}
	if count >= 60 {
		return bson.M{"error": "temporarily_unavailable"}, 429
	}
	total, err := c.CountDocuments(ctx, bson.M{})
	if err != nil {
		return nil, 500
	}
	if total >= 10000 {
		return bson.M{"error": "temporarily_unavailable"}, 429
	}
	now := time.Now()
	expires := now.Add(90 * 24 * time.Hour)
	row := document.MCPOAuthClient{ID: store.MongoID("mcp_" + util.UUID()), Name: strings.TrimSpace(r.Name), RedirectURIs: redirects, CreatedAt: &now, ExpiresAt: &expires}
	if _, err = c.InsertOne(ctx, row); err != nil {
		return nil, 500
	}
	return bson.M{"client_id": string(row.ID), "client_id_issued_at": now.Unix(), "client_name": row.Name, "redirect_uris": redirects, "token_endpoint_auth_method": "none",
		"grant_types": []string{"authorization_code", "refresh_token"}, "response_types": []string{"code"}, "scope": MCPScope}, 201
}

type OAuth struct {
	Tokens
	Endpoint
	ManualRedirects []string
}
type clientIdentity struct {
	name, owner string
	redirects   []string
}

func (s OAuth) registered(ctx context.Context, id string) (*document.MCPOAuthClient, error) {
	return store.One[document.MCPOAuthClient](s.DB.Collection(document.MCPOAuthClientCollection).FindOne(ctx, bson.M{"_id": id, "expiresAt": bson.M{"$gt": time.Now()}}))
}
func (s OAuth) client(ctx context.Context, id string) (clientIdentity, string) {
	if id == "" || util.Length(id) > 80 {
		return clientIdentity{}, "invalid_client"
	}
	if strings.HasPrefix(id, "mcp_") {
		c, err := s.registered(ctx, id)
		if err != nil {
			return clientIdentity{}, "server_error"
		}
		if c == nil {
			return clientIdentity{}, "invalid_client"
		}
		return clientIdentity{name: c.Name, redirects: c.RedirectURIs}, ""
	}
	t, err := store.One[document.IntegrationToken](s.DB.Collection(document.IntegrationTokenCollection).FindOne(ctx, bson.M{"_id": store.MongoID(id)}))
	if err != nil {
		return clientIdentity{}, "server_error"
	}
	if t == nil || !active(*t) || t.Scope != MCP || t.OauthClientID != "" || t.OwnerUserID == "" {
		return clientIdentity{}, "invalid_client"
	}
	redirects := s.ManualRedirects
	if strings.TrimSpace(t.RedirectURI) != "" {
		redirects = []string{t.RedirectURI}
	}
	for _, uri := range redirects {
		if !RedirectURI(uri) {
			return clientIdentity{}, "invalid_request"
		}
	}
	return clientIdentity{name: t.Name, owner: t.OwnerUserID, redirects: redirects}, ""
}

// A grant remains usable only while the profile still permits the linked client.
func (s OAuth) connection(ctx context.Context, g *document.MCPAuthorization) (*document.IntegrationToken, error) {
	if g == nil {
		return nil, nil
	}
	id := g.TokenID
	if id == "" {
		id = g.ClientID
	}
	t, err := repository.OwnerToken(ctx, s.DB, id, g.OwnerUserID)
	if err != nil || t == nil || !active(*t) || t.Scope != MCP {
		return nil, err
	}
	if t.OauthClientID == "" {
		if string(t.ID) != g.ClientID {
			return nil, nil
		}
	} else {
		if t.OauthClientID != g.ClientID {
			return nil, nil
		}
		c, err := s.registered(ctx, g.ClientID)
		if err != nil || c == nil {
			return nil, err
		}
	}
	profile, err := loadProfile(ctx, s.DB, t.OwnerUserID)
	if err != nil || profile == nil || profile.Access.Effective(id, true) == dto.Blocked {
		return nil, err
	}
	return t, nil
}

var verifierPattern = regexp.MustCompile("^[A-Za-z0-9._~-]{43,128}$")
var bearerPattern = regexp.MustCompile("^mca_[A-Za-z0-9_-]{43}$")

func (s OAuth) Exchange(ctx context.Context, form url.Values, clientID string, secret *string, address string) (bson.M, string) {
	client, reason := s.client(ctx, clientID)
	if reason != "" {
		return nil, reason
	}
	if client.owner == "" {
		if secret != nil {
			return nil, "unauthorized_client"
		}
	} else {
		if secret == nil {
			return nil, "unauthorized_client"
		}
		identity, err := s.Tokens.Authenticate(ctx, *secret, clientID, address, MCP)
		if err != nil {
			return nil, "server_error"
		}
		if identity == nil || identity.TokenID != clientID {
			return nil, "unauthorized_client"
		}
	}
	resource := s.Resource()
	if form.Get("resource") != resource {
		return nil, "invalid_target"
	}
	if form.Has("scope") && form.Get("scope") != MCPScope {
		return nil, "invalid_scope"
	}
	grants := repository.Authorizations{DB: s.DB}
	access, refresh := RandomValue("mca_"), RandomValue("mcr_")
	var expires time.Time
	switch form.Get("grant_type") {
	case "authorization_code":
		verifier := form.Get("code_verifier")
		if !verifierPattern.MatchString(verifier) || !form.Has("code") || util.Length(form.Get("code")) > 256 {
			return nil, "invalid_grant"
		}
		code, err := grants.ConsumeCode(ctx, hash(form.Get("code")), clientID, form.Get("redirect_uri"), resource, hash(verifier))
		if err != nil {
			return nil, "server_error"
		}
		token, err := s.connection(ctx, code)
		if err != nil {
			return nil, "server_error"
		}
		if token == nil || client.owner != "" && client.owner != code.OwnerUserID {
			return nil, "invalid_grant"
		}
		expires = *util.ParseExactInstant(token.ExpiresAtISO)
		accessExpires := time.Now().Add(time.Hour)
		grant := document.MCPAuthorization{ID: store.MongoID(util.UUID()), Kind: "grant", ClientID: clientID, TokenID: string(token.ID), OwnerUserID: code.OwnerUserID,
			Resource: resource, AccessHash: hash(access), RefreshHash: hash(refresh), UsedRefreshHashes: []string{}, AccessExpiresAt: &accessExpires, ExpiresAt: &expires}
		if grants.Save(ctx, grant) != nil {
			return nil, "server_error"
		}
	case "refresh_token":
		if !form.Has("refresh_token") || util.Length(form.Get("refresh_token")) > 256 {
			return nil, "invalid_grant"
		}
		old := hash(form.Get("refresh_token"))
		grant, err := grants.Rotate(ctx, old, clientID, resource, hash(access), hash(refresh))
		if err != nil {
			return nil, "server_error"
		}
		if grant == nil {
			if grants.RevokeReplayedRefresh(ctx, old, clientID) != nil {
				return nil, "server_error"
			}
			return nil, "invalid_grant"
		}
		token, err := s.connection(ctx, grant)
		if err != nil {
			return nil, "server_error"
		}
		if token == nil || grant.ExpiresAt == nil {
			return nil, "invalid_grant"
		}
		expires = *grant.ExpiresAt
	default:
		return nil, "unsupported_grant_type"
	}
	return bson.M{"access_token": access, "refresh_token": refresh, "token_type": "Bearer", "expires_in": min(3600, max(0, expires.Unix()-time.Now().Unix())), "scope": MCPScope}, ""
}

func (s OAuth) Bearer(ctx context.Context, bearer string) (*api.IntegrationClientIdentity, error) {
	if !bearerPattern.MatchString(bearer) {
		return nil, nil
	}
	grant, err := (repository.Authorizations{DB: s.DB}).Access(ctx, hash(bearer), s.Resource())
	if err != nil {
		return nil, err
	}
	t, err := s.connection(ctx, grant)
	if err != nil || t == nil {
		return nil, err
	}
	return &api.IntegrationClientIdentity{OwnerUserID: t.OwnerUserID, TokenID: string(t.ID), ClientID: grant.ClientID, Scope: MCP, AccessMode: dto.Write, GrantID: string(grant.ID)}, nil
}

func (s OAuth) ActiveGrant(ctx context.Context, id, owner, token, client string) (bool, error) {
	g, err := (repository.Authorizations{DB: s.DB}).ActiveGrant(ctx, id, owner, client, s.Resource())
	if err != nil {
		return false, err
	}
	t, err := s.connection(ctx, g)
	return t != nil && string(t.ID) == token, err
}

type Authorization struct {
	ClientID     string  `json:"clientId"`
	RedirectURI  string  `json:"redirectUri"`
	Resource     string  `json:"resource"`
	Scope        string  `json:"scope"`
	ResponseType string  `json:"responseType"`
	Challenge    string  `json:"codeChallenge"`
	Method       string  `json:"codeChallengeMethod"`
	State        *string `json:"state"`
}
type Consent struct {
	Authorization Authorization `json:"authorization"`
	Approve       bool          `json:"approve"`
	ProfileID     *string       `json:"profileId"`
}

type Workspace func(context.Context, *mongo.Database, string, string, string) (string, int)

var challengePattern = regexp.MustCompile("^[A-Za-z0-9_-]{43}$")

func (s OAuth) Authorize(ctx context.Context, actor string, request Consent, consent bool, workspace Workspace) (bson.M, int) {
	r := request.Authorization
	if r.ResponseType != "code" || r.Method != "S256" || !challengePattern.MatchString(r.Challenge) || r.State != nil && util.Length(*r.State) > 1024 {
		return nil, 400
	}
	client, reason := s.client(ctx, r.ClientID)
	if reason == "server_error" {
		return nil, 500
	}
	if reason != "" || !slices.Contains(client.redirects, r.RedirectURI) || r.Resource != s.Resource() || r.Scope != MCPScope {
		return nil, 400
	}
	owner := client.owner
	if owner == "" {
		owner = actor
		if consent {
			if request.ProfileID == nil {
				return nil, 400
			}
			owner = *request.ProfileID
		}
	}
	if consent && request.ProfileID != nil && *request.ProfileID != owner {
		return nil, 400
	}
	profile, err := loadProfile(ctx, s.DB, owner)
	if err != nil {
		return nil, 500
	}
	if profile == nil {
		return nil, 400
	}
	if actor != owner {
		current, err := loadProfile(ctx, s.DB, actor)
		if err != nil {
			return nil, 500
		}
		if current == nil {
			return nil, 400
		}
		if current.AccountID != profile.AccountID {
			return nil, 403
		}
	}
	var group any
	if strings.TrimSpace(profile.Workspace) != "" {
		if workspace == nil {
			return nil, 400
		}
		name, status := workspace(ctx, s.DB, owner, profile.AccountID, profile.Workspace)
		if status != 200 {
			return nil, status
		}
		group = name
	}
	id := r.ClientID
	if !consent {
		if client.owner == "" {
			id = ""
			tokens, status := s.Active(ctx, owner)
			if status != 200 {
				return nil, status
			}
			for _, t := range tokens {
				if t.Scope == MCP && t.OauthClientID == r.ClientID {
					id = string(t.ID)
					break
				}
			}
		}
		return bson.M{"clientName": client.name, "profileName": profile.Name, "groupName": group, "redirectUri": r.RedirectURI, "profileId": owner, "accessMode": profile.Access.Effective(id, true)}, 200
	}
	response := "error=access_denied"
	if request.Approve {
		if profile.Access.MCP == dto.Blocked {
			return nil, 400
		}
		if client.owner == "" {
			t, _, status := s.Create(ctx, owner, MCP, TokenRequest{Name: client.name}, r.RedirectURI, r.ClientID)
			if status != 200 {
				return nil, status
			}
			id = string(t.ID)
		}
		if profile.Access.Effective(id, true) == dto.Blocked {
			return nil, 400
		}
		code := RandomValue("mcc_")
		expires := time.Now().Add(5 * time.Minute)
		value := document.MCPAuthorization{ID: store.MongoID(hash(code)), Kind: "code", ClientID: r.ClientID, TokenID: id, OwnerUserID: owner, RedirectURI: r.RedirectURI, Resource: r.Resource, Challenge: r.Challenge, ExpiresAt: &expires}
		if err := (repository.Authorizations{DB: s.DB}).Save(ctx, value); err != nil {
			return nil, 500
		}
		response = "code=" + code
	}
	sep := "?"
	if strings.Contains(r.RedirectURI, "?") {
		sep = "&"
	}
	callback := r.RedirectURI + sep + response + "&iss=" + formEncode(s.Origin)
	if r.State != nil {
		callback += "&state=" + formEncode(*r.State)
	}
	return bson.M{"url": callback}, 200
}

func formEncode(s string) string {
	return strings.NewReplacer("~", "%7E", "%2A", "*").Replace(url.QueryEscape(s))
}
