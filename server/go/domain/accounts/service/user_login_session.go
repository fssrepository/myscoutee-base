package service

import (
	"context"
	"crypto/rand"
	"crypto/sha256"
	"encoding/base64"
	"encoding/hex"
	"errors"
	"fmt"
	"regexp"
	"strings"
	"time"
	"unicode/utf8"

	"go.mongodb.org/mongo-driver/v2/bson"
	"go.mongodb.org/mongo-driver/v2/mongo"
	"go.mongodb.org/mongo-driver/v2/mongo/options"

	store "github.com/fssrepository/myscoutee-base/server/go/common/mongo"
	"github.com/fssrepository/myscoutee-base/server/go/common/util"
	"github.com/fssrepository/myscoutee-base/server/go/domain/accounts/api"
	"github.com/fssrepository/myscoutee-base/server/go/domain/accounts/document"
	"github.com/fssrepository/myscoutee-base/server/go/domain/accounts/repository"
	notifications "github.com/fssrepository/myscoutee-base/server/go/domain/notifications/api"
)

const sessionTTL = 8 * time.Hour

var opaqueID = regexp.MustCompile("^[A-Za-z0-9._:-]{1,128}$")
var tokenNonce = regexp.MustCompile("^[0-9a-f]{64}$")
var ErrLoginIdentity = errors.New("login attempt identity is already in use")
var ErrInactive = errors.New("app session is not active")
var ErrLoginID = errors.New("invalid session or attempt identifier")

type Sessions struct {
	DB    *mongo.Database
	Demo  bool
	Limit int
}

type Login struct {
	UserID, SessionID, AttemptID, Provider, Agent, Address, AlertPath string
	EmailVerified                                                     bool
	Profile                                                           SessionProfile
}

type SessionProfile struct {
	ID       string  `json:"id"`
	Name     string  `json:"name"`
	Email    string  `json:"email"`
	Initials string  `json:"initials"`
	ImageURL *string `json:"imageUrl"`
}

type AppSession struct {
	SessionID   string         `json:"sessionId"`
	AccessToken string         `json:"accessToken"`
	ExpiresAt   string         `json:"expiresAt"`
	Profile     SessionProfile `json:"profile"`
}

type LoginResult struct {
	Accepted           bool        `json:"accepted"`
	ExistingSession    bool        `json:"existingSession"`
	Outcome            string      `json:"outcome"`
	ActiveSessionCount int         `json:"activeSessionCount"`
	MaxActiveSessions  int         `json:"maxActiveSessions"`
	Message            *string     `json:"message"`
	Session            *AppSession `json:"session"`
}

type SessionCredential struct {
	UserID, SessionID string
	EmailVerified     bool
}

func sessionHash(s string) string {
	hash := sha256.Sum256([]byte(strings.TrimSpace(s)))
	return hex.EncodeToString(hash[:])
}

func client(agent string) (browser, os, device string) {
	ua := strings.ToLower(agent)
	has := func(s string) bool { return strings.Contains(ua, s) }
	browser, os, device = "Browser", "unknown OS", "desktop"
	switch {
	case has("edg/"):
		browser = "Edge"
	case has("firefox/"):
		browser = "Firefox"
	case has("chrome/") || has("crios/"):
		browser = "Chrome"
	case has("safari/"):
		browser = "Safari"
	}
	switch {
	case has("android"):
		os = "Android"
	case has("iphone") || has("ipad"):
		os = "iOS"
	case has("windows"):
		os = "Windows"
	case has("mac os") || has("macintosh"):
		os = "macOS"
	case has("linux"):
		os = "Linux"
	}
	if has("mobile") || has("android") || has("iphone") {
		device = "mobile"
	}
	return
}

func (s Sessions) states() *mongo.Collection {
	return s.DB.Collection(document.UserSessionStateCollection)
}

func (s Sessions) state(ctx context.Context, user string) (*document.UserSessionState, error) {
	return store.One[document.UserSessionState](s.states().FindOne(ctx, bson.M{"_id": user}))
}

func active(state *document.UserSessionState, id string) *document.ActiveSession {
	if state != nil {
		for i := range state.ActiveSessions {
			session := &state.ActiveSessions[i]
			if strings.TrimSpace(session.SessionID) == id {
				return session
			}
		}
	}
	return nil
}

func bySession(user, id string) bson.M { return bson.M{"_id": user, "activeSessions.sessionId": id} }
func (s Sessions) admit(ctx context.Context, l Login, now time.Time, label string) (*document.UserSessionState, bool, bool, error) {
	states := s.states()
	key := bson.M{"_id": l.UserID}
	ts := util.ISO(now)
	_, err := states.UpdateOne(ctx, key, bson.M{"$setOnInsert": bson.M{"userId": l.UserID, "activeSessions": bson.A{}, "createdDate": ts, "updatedDate": ts}}, options.UpdateOne().SetUpsert(true))
	if err != nil && !mongo.IsDuplicateKeyError(err) {
		return nil, false, false, err
	}
	if !s.Demo {
		expired := bson.M{"$or": bson.A{bson.M{"accessTokenExpiresAt": bson.M{"$lte": now}}, bson.M{"accessTokenExpiresAt": bson.M{"$exists": false}}}}
		if _, err = states.UpdateOne(ctx, key, bson.M{"$pull": bson.M{"activeSessions": expired}}); err != nil {
			return nil, false, false, err
		}
	}
	match := bySession(l.UserID, l.SessionID)
	after := options.FindOneAndUpdate().SetReturnDocument(options.After)
	state, err := store.One[document.UserSessionState](states.FindOneAndUpdate(ctx, match, bson.M{"$set": bson.M{"activeSessions.$.lastSeenAtIso": ts, "updatedDate": ts}}, after))
	if state != nil || err != nil {
		return state, true, true, err
	}
	entry := bson.M{"sessionId": l.SessionID, "clientLabel": label, "provider": l.Provider, "createdAtIso": ts, "lastSeenAtIso": ts, "emailVerified": false}
	if !s.Demo {
		entry["accessTokenExpiresAt"] = now.Add(sessionTTL)
	}
	// The limit and absence of this session are tested in the same write.
	match["activeSessions.sessionId"] = bson.M{"$ne": l.SessionID}
	if s.Limit > 0 {
		match[fmt.Sprintf("activeSessions.%d", s.Limit-1)] = bson.M{"$exists": false}
	}
	state, err = store.One[document.UserSessionState](states.FindOneAndUpdate(ctx, match, bson.M{"$push": bson.M{"activeSessions": entry}, "$set": bson.M{"updatedDate": ts}}, after))
	if state != nil || err != nil {
		return state, true, false, err
	}
	state, err = s.state(ctx, l.UserID)
	existing := active(state, l.SessionID) != nil
	if !existing && s.Limit < 0 && err == nil {
		err = errors.New("unable to register the session")
	}
	return state, existing, existing, err
}

type NotifyOnce func(context.Context, string, notifications.NotificationIntent) error

func (s Sessions) Register(ctx context.Context, l Login, notify NotifyOnce) (LoginResult, error) {
	l.SessionID = strings.TrimSpace(l.SessionID)
	l.AttemptID = strings.TrimSpace(l.AttemptID)
	if l.UserID == "" || !opaqueID.MatchString(l.SessionID) || !opaqueID.MatchString(l.AttemptID) {
		return LoginResult{}, ErrLoginID
	}
	audit, err := repository.LoginAttempt(ctx, s.DB, l.AttemptID)
	if err != nil {
		return LoginResult{}, err
	}
	var state *document.UserSessionState
	existing := audit != nil
	if existing {
		if l.UserID != audit.UserID || l.SessionID != audit.SessionID {
			return LoginResult{}, ErrLoginIdentity
		}
		state, err = s.state(ctx, l.UserID)
		if err != nil {
			return LoginResult{}, err
		}
	} else {
		now := time.Now()
		browser, os, device := client(l.Agent)
		label := browser + " on " + os + " " + device
		var accepted bool
		state, accepted, existing, err = s.admit(ctx, l, now, label)
		if err != nil {
			return LoginResult{}, err
		}
		outcome := "BLOCKED_LIMIT"
		if accepted {
			outcome = "ACCEPTED"
		}
		address := strings.TrimSpace(l.Address)
		if len(address) > 128 {
			address = address[:128]
		}
		audit = &document.UserLoginAudit{ID: store.MongoID(bson.NewObjectID().Hex()), UserID: l.UserID, SessionID: l.SessionID, AttemptID: l.AttemptID, Provider: l.Provider, Outcome: outcome, AttemptedAtISO: util.ISO(now), SourceAddress: address, UserAgentHash: sessionHash(l.Agent), ClientLabel: label, Browser: browser, OperatingSystem: os, DeviceType: device}
		if _, err = s.DB.Collection(document.UserLoginAuditCollection).InsertOne(ctx, audit); err != nil {
			if !mongo.IsDuplicateKeyError(err) {
				return LoginResult{}, err
			}
			audit, err = repository.LoginAttempt(ctx, s.DB, l.AttemptID)
			if err != nil {
				return LoginResult{}, err
			}
			if audit == nil || audit.UserID != l.UserID || audit.SessionID != l.SessionID {
				return LoginResult{}, ErrLoginIdentity
			}
		}
		if !accepted || !existing && state != nil && len(state.ActiveSessions) > 1 {
			if err = notify(ctx, "security-login:"+l.AttemptID, l.alert(audit, accepted)); err != nil {
				return LoginResult{}, err
			}
		}
	}
	result := LoginResult{Accepted: audit.Outcome == "ACCEPTED", ExistingSession: existing, Outcome: audit.Outcome, MaxActiveSessions: s.Limit}
	if state != nil {
		result.ActiveSessionCount = len(state.ActiveSessions)
	}
	if !result.Accepted {
		message := "The active-session limit has been reached."
		result.Message = &message
	} else if !s.Demo {
		result.Session, err = s.issue(ctx, l)
	}
	return result, err
}

func (l Login) alert(a *document.UserLoginAudit, accepted bool) notifications.NotificationIntent {
	key, tone, body := "new", "warning", "New login from "+a.ClientLabel+"."
	if !accepted {
		key, tone, body = "blocked", "danger", "Blocked login attempt from "+a.ClientLabel+" because the active-session limit has been reached."
	}
	return notifications.NotificationIntent{Type: "security-login", EntityType: "security", EntityID: a.AttemptID, RecipientScope: "account", RecipientUserIDs: []string{a.UserID}, Title: "Security alert", Body: body, ClickURL: l.AlertPath, Tag: "security-login-" + a.AttemptID, CreatedUser: a.UserID, Payload: map[string]string{
		"notification_title_key": "notification.security.login.title", "notification_message_key": "notification.security.login." + key + ".message", "clientLabel": a.ClientLabel, "loginOutcome": a.Outcome, "loginAttemptId": a.AttemptID, "notification_tone": tone}}
}

func (s Sessions) issue(ctx context.Context, l Login) (*AppSession, error) {
	var nonce [32]byte
	rand.Read(nonce[:])
	encode := base64.RawURLEncoding.EncodeToString
	token := encode([]byte(l.UserID)) + "." + encode([]byte(l.SessionID)) + "." + hex.EncodeToString(nonce[:])
	expires := time.Now().Add(sessionTTL)
	updated, err := s.states().UpdateOne(ctx, bySession(l.UserID, l.SessionID), bson.M{"$set": bson.M{"activeSessions.$.accessTokenHash": sessionHash(token), "activeSessions.$.accessTokenExpiresAt": expires, "activeSessions.$.emailVerified": l.EmailVerified}})
	if err != nil {
		return nil, err
	}
	if updated.MatchedCount != 1 {
		return nil, ErrInactive
	}
	return &AppSession{l.SessionID, token, util.ISO(expires), l.Profile}, nil
}

func decodeSession(token string) (string, string) {
	if len(token) > 1024 {
		return "", ""
	}
	parts := strings.Split(token, ".")
	if len(parts) != 3 || !tokenNonce.MatchString(parts[2]) {
		return "", ""
	}
	decode := func(s string) string {
		enc := base64.RawURLEncoding
		if strings.HasSuffix(s, "=") {
			enc = base64.URLEncoding
		}
		b, err := enc.DecodeString(s)
		if err != nil || !utf8.Valid(b) {
			return ""
		}
		return strings.TrimSpace(string(b))
	}
	user, id := decode(parts[0]), decode(parts[1])
	if user == "" || util.Length(user) > 256 || !opaqueID.MatchString(id) {
		return "", ""
	}
	return user, id
}

func (s Sessions) Authenticate(ctx context.Context, token string) (*SessionCredential, error) {
	user, id := decodeSession(token)
	if user == "" || s.Demo {
		return nil, nil
	}
	match := bson.M{"sessionId": id, "accessTokenHash": sessionHash(token), "accessTokenExpiresAt": bson.M{"$gt": time.Now()}}
	criteria := bson.M{"$elemMatch": match}
	state, err := store.One[document.UserSessionState](s.states().FindOne(ctx, bson.M{"_id": user, "activeSessions": criteria}, options.FindOne().SetProjection(bson.M{"activeSessions": criteria})))
	session := active(state, id)
	if session == nil || err != nil {
		return nil, err
	}
	return &SessionCredential{user, id, session.EmailVerified}, nil
}

func (s Sessions) Allowed(ctx context.Context, user, id string) (bool, error) {
	state, err := s.state(ctx, user)
	if err != nil {
		return false, err
	}
	id = strings.TrimSpace(id)
	return state == nil || opaqueID.MatchString(id) && active(state, id) != nil, nil
}

func (s Sessions) Logout(ctx context.Context, user, profile, id string) error {
	now := util.ISO(time.Now())
	if err := RecordSessionAction(ctx, s.DB, profile, "logout", "session", now); err != nil {
		return err
	}
	id = strings.TrimSpace(id)
	if !opaqueID.MatchString(id) {
		return nil
	}
	_, err := s.states().UpdateOne(ctx, bySession(user, id), bson.M{"$pull": bson.M{"activeSessions": bson.M{"sessionId": id}}, "$set": bson.M{"updatedDate": now}})
	return err
}

func (s Sessions) MediaToken(ctx context.Context, user, id string) (*api.MediaToken, error) {
	state, err := s.state(ctx, user)
	a := active(state, id)
	if err != nil || a == nil {
		return nil, err
	}
	return &api.MediaToken{Hash: a.MediaTokenHash}, nil
}

func (s Sessions) ReplaceMediaToken(ctx context.Context, user, id, hash string) (bool, error) {
	r, err := s.states().UpdateOne(ctx, bySession(user, id), bson.M{"$set": bson.M{"activeSessions.$.mediaTokenHash": hash}})
	return err == nil && r.MatchedCount == 1, err
}

func (s Sessions) AuthenticateMediaToken(ctx context.Context, user, hash string) (string, error) {
	criteria := bson.M{"mediaTokenHash": hash}
	if !s.Demo {
		criteria["accessTokenExpiresAt"] = bson.M{"$gt": time.Now()}
	}
	state, err := store.One[document.UserSessionState](s.states().FindOne(ctx, bson.M{"_id": user, "activeSessions": bson.M{"$elemMatch": criteria}}, options.FindOne().SetProjection(bson.M{"_id": 1})))
	if state == nil || err != nil {
		return "", err
	}
	return user, nil
}
