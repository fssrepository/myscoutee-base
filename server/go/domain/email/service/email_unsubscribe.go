package service

import (
	"context"
	"crypto/sha256"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"errors"
	"net/url"
	"os"
	"strings"
	"time"

	"go.mongodb.org/mongo-driver/v2/bson"
	"go.mongodb.org/mongo-driver/v2/mongo"
	"go.mongodb.org/mongo-driver/v2/mongo/options"

	"github.com/fssrepository/myscoutee-base/server/go/common/bootstrap"
	"github.com/fssrepository/myscoutee-base/server/go/common/util"
	"github.com/fssrepository/myscoutee-base/server/go/domain/platform/api"
	"github.com/fssrepository/myscoutee-base/server/go/domain/platform/dto"
)

type Subscriptions struct{ Secrets api.EmailSecrets }
type ticket struct {
	RecipientHash string `json:"recipientHash"`
	Mode          string `json:"mode"`
}

var ErrInvalidTicket = errors.New("email.unsubscribe.invalid")

const unsubscribed = "emailUnsubscriptions"

func (Subscriptions) BaseURL(_ context.Context) (string, error) {
	if base, ok := os.LookupEnv("EMAIL_BASE_URL"); ok {
		return strings.TrimSpace(base), nil
	}
	if os.Getenv("SPRING_PROFILES_ACTIVE") == "prod" {
		return "https://localhost", nil
	}
	return "http://localhost", nil
}

func (s Subscriptions) PublicURL(ctx context.Context) (string, error) {
	raw, _ := s.BaseURL(ctx)
	base, err := url.Parse(raw)
	if err != nil || base.Hostname() == "" || base.User != nil || strings.ContainsAny(raw, "?#") || (base.Scheme != "http" && base.Scheme != "https") {
		return "", errors.New("invalid email public URL")
	}
	return strings.TrimRight(raw, "/"), nil
}

func recipientHash(email string) (string, error) {
	normalized := strings.ToLower(strings.TrimSpace(email))
	if normalized == "" {
		return "", errors.New("email recipient is missing")
	}
	hash := sha256.Sum256([]byte(normalized))
	return hex.EncodeToString(hash[:]), nil
}

func (s Subscriptions) Link(ctx context.Context, hash string, demo bool) (string, error) {
	mode := "REAL"
	if demo {
		mode = "DEMO"
	}
	return s.ticketLink(ctx, ticket{hash, mode}, json.Marshal)
}

// Encode both layers with the same wire format.
func (s Subscriptions) ticketLink(ctx context.Context, t ticket, encode func(any) ([]byte, error)) (string, error) {
	data, err := encode(t)
	if err != nil {
		return "", err
	}
	env, err := s.Secrets.EncryptEmailSecret(ctx, api.Unsubscribe, string(data))
	if err != nil {
		return "", err
	}
	data, err = encode(env)
	if err != nil {
		return "", err
	}
	base, err := s.PublicURL(ctx)
	if err != nil {
		return "", err
	}
	return base + "/api/public/email/unsubscribe#token=" + base64.RawURLEncoding.EncodeToString(data), nil
}

func (s Subscriptions) decode(ctx context.Context, token string) (ticket, error) {
	var env dto.EncryptedSecret
	var t ticket
	if len(token) < 20 || len(token) > 2048 || strings.ContainsAny(token, "\r\n") {
		return t, ErrInvalidTicket
	}
	data, err := base64.RawURLEncoding.DecodeString(token)
	if err != nil || json.Unmarshal(data, &env) != nil {
		return t, ErrInvalidTicket
	}
	plain, err := s.Secrets.DecryptEmailSecret(ctx, api.Unsubscribe, &env)
	if err != nil || plain == nil || json.Unmarshal([]byte(*plain), &t) != nil || len(t.RecipientHash) != 64 || strings.ToLower(t.RecipientHash) != t.RecipientHash || (t.Mode != "REAL" && t.Mode != "DEMO") {
		return ticket{}, ErrInvalidTicket
	}
	if _, err = hex.DecodeString(t.RecipientHash); err != nil {
		return ticket{}, ErrInvalidTicket
	}
	return t, nil
}

func suppressed(ctx context.Context, db *mongo.Database, hash string) (bool, error) {
	err := db.Collection(unsubscribed).FindOne(ctx, bson.M{"_id": hash}, options.FindOne().SetProjection(bson.M{"_id": 1})).Err()
	if errors.Is(err, mongo.ErrNoDocuments) {
		return false, nil
	}
	return err == nil, err
}

func (s Subscriptions) Apply(ctx context.Context, db bootstrap.Databases, token string, confirm bool) (bool, error) {
	t, err := s.decode(ctx, token)
	if err != nil {
		return false, err
	}
	target := db.Real
	if t.Mode == "DEMO" {
		target = db.Demo
	}
	if !confirm {
		return suppressed(ctx, target, t.RecipientHash)
	}
	_, err = target.Collection(unsubscribed).UpdateOne(ctx, bson.M{"_id": t.RecipientHash}, bson.M{"$setOnInsert": bson.M{"unsubscribedAtIso": util.ISO(time.Now())}}, options.UpdateOne().SetUpsert(true))
	if mongo.IsDuplicateKeyError(err) {
		return suppressed(ctx, target, t.RecipientHash)
	}
	return err == nil, err
}
