package service

import (
	"context"
	"net/http"
	"strings"
	"unicode/utf8"

	"go.mongodb.org/mongo-driver/v2/bson"
	"go.mongodb.org/mongo-driver/v2/mongo"
	"go.mongodb.org/mongo-driver/v2/mongo/options"

	store "github.com/fssrepository/myscoutee-base/server/go/common/mongo"
	"github.com/fssrepository/myscoutee-base/server/go/common/util"
	"github.com/fssrepository/myscoutee-base/server/go/domain/accounts/api"
	"github.com/fssrepository/myscoutee-base/server/go/domain/accounts/security/firebase"
	notify "github.com/fssrepository/myscoutee-base/server/go/domain/notifications/service"
	"github.com/fssrepository/myscoutee-base/server/go/domain/platform/config"
	"github.com/fssrepository/myscoutee-base/server/go/domain/platform/security/bootstrap"
	platform "github.com/fssrepository/myscoutee-base/server/go/domain/platform/service"
)

type LoginRequest struct {
	AttemptID string  `json:"attemptId"`
	Provider  string  `json:"provider"`
	Email     *string `json:"email"`
	Password  *string `json:"password"`
}

func (LoginRequest) String() string { return "LoginRequest[redacted]" }

type Principal struct {
	Workspace bson.M
	api.AuthenticatedActor
	User                      bson.M
	SessionID, Provider       string
	Admin, Operator, Verified bool
	NewAccount                bool
}

func (p Principal) SessionProfile() SessionProfile {
	name := util.FirstNonBlank(field(p.User, "name"), p.Email, p.UserID)
	initials := field(p.User, "initials")
	if initials == "" {
		r, _ := utf8.DecodeRuneInString(name)
		initials = strings.ToUpper(string(r))
	}
	var image *string
	images, _ := p.User["images"].(bson.A)
	for _, v := range images {
		if s, ok := v.(string); ok && strings.TrimSpace(s) != "" {
			image = &s
			break
		}
	}
	return SessionProfile{p.UserID, name, p.Email, initials, image}
}

func (p Principal) AlertPath() string {
	if p.Operator {
		return "/operator"
	}
	if p.Admin {
		return "/admin"
	}
	return "/game"
}

func (a Accounts) Roles() notify.RolePublisher {
	return notify.RolePublisher{Config: a.Config, Settings: a.Settings, Outbox: notify.Outbox{DB: a.DB, Demo: a.Demo, Firebase: a.Config.FirebaseEnabled(), Routing: a.Notifications}}
}

type Accounts struct {
	Notifications notify.Routing
	Sessions
	Config      *config.Runtime
	Passwords   *bootstrap.Bootstrap
	VerifyToken func(context.Context, bool, string) (*firebase.FirebaseCredential, error)
	Settings    *platform.Settings
}

func field(row bson.M, k string) string { s, _ := row[k].(string); return strings.TrimSpace(s) }
func stableID(email string) string {
	return util.NameUUID(strings.ToLower(strings.TrimSpace(email)))
}

func (a Accounts) lookup(ctx context.Context, key, s string) (bson.M, error) {
	if s == "" {
		return nil, nil
	}
	var value any = s
	if key == "_id" {
		value = store.MongoID(s)
	}
	row, err := store.One[bson.M](a.DB.Collection("users").FindOne(ctx, bson.M{key: value}))
	if row == nil {
		return nil, err
	}
	return *row, nil
}

func (a Accounts) FindUser(ctx context.Context, id string) (bson.M, error) {
	id = strings.TrimSpace(id)
	row, err := a.lookup(ctx, "userId", id)
	if err == nil && row == nil {
		return a.lookup(ctx, "_id", id)
	}
	return row, err
}

func (a Accounts) principal(row bson.M, id, email string) *Principal {
	id = util.FirstNonBlank(field(row, "userId"), id)
	email = strings.ToLower(util.FirstNonBlank(email, field(row, "email")))
	operator := row["operator"] == true
	if email == "" {
		if operator {
			email = strings.ToLower(a.Config.MemberUser)
		} else {
			email, _ = firebase.DevelopmentIdentityEmail(id)
		}
	}
	admin := a.Settings.IsAdminEmail(email)
	operator = operator || a.Config.IsOperator(email)
	roles := []string{"U"}
	if admin {
		roles[0] = "A"
	}
	if operator {
		roles = append(roles, "O")
	}
	return &Principal{AuthenticatedActor: api.AuthenticatedActor{UserID: id, Email: email, Authorities: roles}, User: row, Admin: admin, Operator: operator}
}

type delegatedActorKey struct{}

// WithDelegatedActor installs a principal verified by the assembly's trusted transport.
func WithDelegatedActor(r *http.Request, p *Principal) *http.Request {
	return r.WithContext(context.WithValue(r.Context(), delegatedActorKey{}, p))
}

func (a Accounts) Identify(r *http.Request) (*Principal, error) {
	if p, ok := r.Context().Value(delegatedActorKey{}).(*Principal); ok {
		return p, nil
	}
	ctx := r.Context()
	id := strings.TrimSpace(r.Header.Get(api.SessionHeader))
	socket := api.IsSocket(r.URL.Path)
	if id == "" && socket {
		id = strings.TrimSpace(r.URL.Query().Get("sessionId"))
	}
	if a.Demo && (api.BearerToken(r) != "" || (socket && r.URL.Query().Has("token")) || strings.HasPrefix(strings.ToLower(r.Header.Get("Authorization")), "bearer ")) {
		return nil, ErrInactive
	}
	if token := api.BearerToken(r); token != "" || strings.HasPrefix(strings.ToLower(r.Header.Get("Authorization")), "bearer ") {
		cred, err := a.Authenticate(ctx, token)
		if err != nil {
			return nil, err
		}
		if cred == nil || id != "" && id != cred.SessionID {
			return nil, ErrInactive
		}
		user, err := a.FindUser(ctx, cred.UserID)
		if err != nil {
			return nil, err
		}
		if user == nil {
			return nil, ErrInactive
		}
		p := a.principal(user, cred.UserID, "")
		p.Verified = cred.EmailVerified
		p.AccountCredential = true
		p.SessionID = cred.SessionID
		return p, nil
	}
	var user bson.M
	var err error
	var uid, email string
	if a.Demo {
		uid = strings.TrimSpace(r.Header.Get("X-Demo-User-Id"))
		if uid == "" && socket {
			uid = strings.TrimSpace(r.URL.Query().Get("userId"))
		}
		if uid == "" {
			return nil, ErrInactive
		}
		user, err = a.FindUser(ctx, uid)
	} else if a.Config.MemberFallback() {
		uid = strings.TrimSpace(r.URL.Query().Get("userId"))
		if uid == "" {
			email = strings.ToLower(strings.TrimSpace(a.Config.MemberUser))
			user, err = a.lookup(ctx, "email", email)
			if user == nil && err == nil {
				user, err = a.FindUser(ctx, a.Config.MemberUser)
			}
			uid = stableID(email)
		} else {
			user, err = a.FindUser(ctx, uid)
		}
	} else {
		return nil, ErrInactive
	}
	if err != nil {
		return nil, err
	}
	p := a.principal(user, uid, email)
	allowed, err := a.Allowed(ctx, p.UserID, id)
	if err != nil {
		return nil, err
	}
	if !allowed {
		return nil, ErrInactive
	}
	p.SessionID = id
	return p, nil
}

func value(p *string) string {
	if p == nil {
		return ""
	}
	return *p
}

func (a Accounts) LoginProof(r *http.Request, req LoginRequest) (*Principal, int, error) {
	ctx := r.Context()
	password := req.Email != nil || req.Password != nil
	email := strings.ToLower(strings.TrimSpace(value(req.Email)))
	if req.AttemptID == "" || util.Length(req.AttemptID) > 128 || util.Length(req.Provider) > 32 || util.Length(value(req.Password)) > 512 || util.Length(value(req.Email)) > 254 {
		return nil, 400, nil
	}
	if email != "" {
		name, domain, ok := strings.Cut(email, "@")
		if !ok || name == "" || domain == "" || strings.ContainsAny(domain, "@ \t\r\n") {
			return nil, 400, nil
		}
	}
	if a.Demo {
		if password {
			return nil, 400, nil
		}
		id := strings.TrimSpace(r.Header.Get("X-Demo-User-Id"))
		if id == "" {
			return nil, 401, nil
		}
		user, err := a.FindUser(ctx, id)
		if err != nil {
			return nil, 503, err
		}
		p := a.principal(user, id, "")
		p.Provider = strings.ToLower(strings.TrimSpace(req.Provider))
		switch p.Provider {
		case "google", "facebook", "email", "firebase", "demo":
		default:
			p.Provider = "unknown"
		}
		return p, 200, nil
	}
	var credential *firebase.FirebaseCredential
	provider := "password"
	if password {
		if !a.Config.PasswordAllowed(r) {
			return nil, 426, nil
		}
		subject, status := a.Passwords.Check(email, value(req.Password))
		if status != 200 {
			return nil, status, nil
		}
		email = subject
	} else {
		token := api.BearerToken(r)
		if !a.Config.FirebaseEnabled() || a.VerifyToken == nil || token == "" {
			return nil, 401, nil
		}
		var err error
		credential, err = a.VerifyToken(ctx, a.Demo, token)
		if err != nil || credential == nil {
			return nil, 401, nil
		}
		email = strings.ToLower(util.FirstNonBlank(credential.Email, credential.UID+"@firebase.local"))
		provider = "firebase"
		if credential.GoogleID() != "" {
			provider = "google"
		} else if credential.FacebookID() != "" {
			provider = "facebook"
		}
	}
	p, err := a.verifiedUser(ctx, email, credential)
	if err != nil {
		return nil, 503, err
	}
	if p == nil {
		return nil, 401, nil
	}
	p.AccountCredential = true
	p.Provider = provider
	p.Verified = credential != nil && credential.EmailVerified
	return p, 200, nil
}

func (a Accounts) verifiedUser(ctx context.Context, email string, c *firebase.FirebaseCredential) (*Principal, error) {
	admin := a.Settings.IsAdminEmail(email)
	operator := a.Config.IsOperator(email)
	id := stableID(email)
	var user bson.M
	var err error
	if admin && c != nil {
		user, err = a.FindUser(ctx, email)
	}
	if err == nil && user == nil {
		user, err = a.lookup(ctx, "email", email)
	}
	if err != nil {
		return nil, err
	}
	fields := bson.M{}
	if c != nil {
		matched := false
		for _, pair := range [][2]string{{"facebookId", c.FacebookID()}, {"googleId", c.GoogleID()}, {"firebaseUid", c.UID}} {
			key, v := pair[0], strings.TrimSpace(pair[1])
			if v == "" {
				continue
			}
			fields[key] = v
			if matched {
				continue
			}
			other, err := a.lookup(ctx, key, v)
			if err != nil {
				return nil, err
			}
			if other != nil {
				if user != nil && field(user, "userId") != field(other, "userId") {
					return nil, nil
				}
				matched = true
				user = other
			}
		}
	}
	if user == nil {
		user, err = a.FindUser(ctx, id)
		if err != nil {
			return nil, err
		}
	}
	if user == nil && admin && !operator {
		return a.principal(nil, id, email), nil
	}
	if c == nil && !operator {
		return nil, nil
	}
	if user == nil {
		name := ""
		if c != nil {
			name = strings.TrimSpace(c.Name)
		}
		user = newAccount(id, email, name, operator)
		for k, v := range fields {
			user[k] = v
		}
		_, err = a.DB.Collection("users").InsertOne(ctx, user)
		if err == nil {
			principal := a.principal(user, id, email)
			principal.NewAccount = true
			return principal, nil
		}
		if !mongo.IsDuplicateKeyError(err) {
			return nil, err
		}
		user, err = a.FindUser(ctx, id)
		if err != nil || user == nil {
			return nil, err
		}
	}
	if c == nil {
		fields = bson.M{"operator": true, "hostTier": "Operator", "statusText": "Operator workspace", "status": "A", "profileStatus": "public"}
		if field(user, "name") == "" {
			fields["name"] = "Operator"
		}
		if field(user, "initials") == "" {
			fields["initials"] = accountInitials(email)
		}
	} else {
		fields["email"] = email
	}
	for k, v := range fields {
		if user[k] == v {
			delete(fields, k)
		}
	}
	update := bson.M{}
	if len(fields) != 0 {
		update["$set"] = fields
	}
	if c == nil && field(user, "deletedAtIso") != "" {
		update["$unset"] = bson.M{"deletedAtIso": ""}
	}
	if len(update) > 0 {
		err = a.DB.Collection("users").FindOneAndUpdate(ctx, bson.M{"_id": user["_id"]}, update, options.FindOneAndUpdate().SetReturnDocument(options.After)).Decode(&user)
		if err != nil {
			return nil, err
		}
	}
	return a.principal(user, id, email), nil
}
