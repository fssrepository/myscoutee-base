package service

import (
	"context"
	"errors"
	"regexp"
	"strings"
	"time"

	"go.mongodb.org/mongo-driver/v2/bson"
	"go.mongodb.org/mongo-driver/v2/mongo"
	"go.mongodb.org/mongo-driver/v2/mongo/options"

	"github.com/fssrepository/myscoutee-base/server/go/common/util"
	"github.com/fssrepository/myscoutee-base/server/go/domain/email/api"
	platform "github.com/fssrepository/myscoutee-base/server/go/domain/platform/api"
	"github.com/fssrepository/myscoutee-base/server/go/domain/platform/dto"
)

var _ api.Sending = Delivery{}

const emailSettings = "operatorEmailConfigurations"

var ErrChanged = errors.New("operator.email.changed")
var ErrInvalid = errors.New("operator.email.invalid")
var senderEmail = regexp.MustCompile(`^[^\s@]+@[^\s@][^\s@.]*\.[^\s@]+$`)

type configuration struct {
	Revision   int64                `bson:"revision"`
	Enabled    bool                 `bson:"enabled"`
	ProviderID string               `bson:"providerId"`
	FromEmail  string               `bson:"fromEmail"`
	FromName   string               `bson:"fromName"`
	Credential *dto.EncryptedSecret `bson:"credential"`
}

type Save struct {
	ExpectedRevision int64  `json:"expectedRevision"`
	Enabled          bool   `json:"enabled"`
	ProviderID       string `json:"providerId"`
	FromEmail        string `json:"fromEmail"`
	FromName         string `json:"fromName"`
	Credential       string `json:"credential,omitempty"`
	ClearCredential  bool   `json:"clearCredential"`
}

func (d Delivery) load(ctx context.Context) (configuration, error) {
	var c configuration
	err := d.DB.Collection(emailSettings).FindOne(ctx, bson.M{"_id": "global"}).Decode(&c)
	if errors.Is(err, mongo.ErrNoDocuments) {
		return configuration{}, nil
	}
	return c, err
}

func (d Delivery) Snapshot(ctx context.Context) (bson.M, error) {
	c, err := d.load(ctx)
	if err != nil {
		return nil, err
	}
	return bson.M{"revision": c.Revision, "enabled": c.Enabled, "providerId": c.ProviderID, "fromEmail": c.FromEmail, "fromName": c.FromName, "credentialConfigured": c.Credential != nil, "availableProviders": []bson.M{{"id": "sendgrid", "label": "SendGrid", "icon": "mail", "palette": "blue"}}}, nil
}

func (d Delivery) Save(ctx context.Context, q Save) (bson.M, error) {
	c, err := d.load(ctx)
	if err != nil {
		return nil, err
	}
	if c.Revision != q.ExpectedRevision {
		return nil, ErrChanged
	}
	id, from, name, secret := strings.TrimSpace(q.ProviderID), strings.TrimSpace(q.FromEmail), strings.TrimSpace(q.FromName), strings.TrimSpace(q.Credential)
	if id != "" && id != "sendgrid" || util.Length(name) > 100 || util.Length(from) > 254 || from != "" && !senderEmail.MatchString(from) || util.Length(secret) > 4096 || strings.ContainsAny(secret, "\r\n") {
		return nil, ErrInvalid
	}
	cred := c.Credential
	if q.ClearCredential || id != c.ProviderID {
		cred = nil
	}
	if secret != "" {
		cred, err = d.Subscriptions.Secrets.EncryptEmailSecret(ctx, platform.Provider, secret)
		if err != nil {
			return nil, err
		}
	}
	if q.Enabled && (id == "" || from == "" || cred == nil) {
		return nil, ErrInvalid
	}
	fields := bson.M{"providerId": id, "enabled": q.Enabled, "fromEmail": from, "fromName": name, "credential": cred, "updatedAtIso": util.ISO(time.Now())}
	result, err := d.DB.Collection(emailSettings).UpdateOne(ctx, bson.M{"_id": "global", "revision": c.Revision}, bson.M{"$inc": bson.M{"revision": int64(1)}, "$set": fields}, options.UpdateOne().SetUpsert(c.Revision == 0))
	if mongo.IsDuplicateKeyError(err) || err == nil && result.MatchedCount+result.UpsertedCount == 0 {
		return nil, ErrChanged
	}
	if err != nil {
		return nil, err
	}
	return d.Snapshot(ctx)
}

func (d Delivery) Enabled(ctx context.Context) (bool, error) {
	c, err := d.load(ctx)
	return c.Enabled && c.Credential != nil, err
}

func (d Delivery) Send(ctx context.Context, q api.EmailSendRequest) (api.EmailSendResult, error) {
	c, err := d.load(ctx)
	if err != nil {
		return api.EmailSendResult{}, err
	}
	if !c.Enabled || c.Credential == nil {
		return rejected("Email provider is not configured."), nil
	}
	if c.ProviderID != "sendgrid" {
		return rejected("Email provider is unavailable."), nil
	}
	key, err := d.Subscriptions.Secrets.DecryptEmailSecret(ctx, platform.Provider, c.Credential)
	if err != nil {
		return api.EmailSendResult{}, err
	}
	if key == nil {
		return rejected("Missing SendGrid API key."), nil
	}
	q.FromEmail, q.FromName, q.ReplyTo = c.FromEmail, c.FromName, c.FromEmail
	return d.deliver(ctx, c.ProviderID, q, *key)
}
