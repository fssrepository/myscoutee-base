package service

import (
	"context"
	"os"
	"strings"

	"go.mongodb.org/mongo-driver/v2/mongo"

	"github.com/fssrepository/myscoutee-base/server/go/common/util"
	"github.com/fssrepository/myscoutee-base/server/go/domain/email/api"
	i18n "github.com/fssrepository/myscoutee-base/server/go/domain/localization/service"
)

type Delivery struct {
	DB            *mongo.Database
	Demo          bool
	Labels        *i18n.Cache
	Subscriptions Subscriptions
}

func CurrentProviderKey() string {
	if strings.EqualFold(strings.TrimSpace(os.Getenv("EMAIL_PROVIDER")), "sendgrid") {
		return "sendgrid"
	}
	return "noop"
}

func rejected(reason string) api.EmailSendResult { return api.EmailSendResult{ErrorMessage: reason} }

func (d Delivery) SendDefault(ctx context.Context, q api.EmailSendRequest) (api.EmailSendResult, error) {
	return d.deliver(ctx, CurrentProviderKey(), q, os.Getenv("EMAIL_SENDGRID_API_KEY"))
}

func (d Delivery) deliver(ctx context.Context, provider string, q api.EmailSendRequest, key string) (api.EmailSendResult, error) {
	hash, err := recipientHash(q.ToEmail)
	if err != nil {
		return api.EmailSendResult{}, err
	}
	skip, err := suppressed(ctx, d.DB, hash)
	if err != nil {
		return api.EmailSendResult{}, err
	}
	if skip {
		return api.Unsubscribed(), nil
	}
	link, err := d.Subscriptions.Link(ctx, hash, d.Demo)
	if err != nil {
		return api.EmailSendResult{}, err
	}
	decorated, err := d.decorate(ctx, q, link)
	if err != nil {
		return api.EmailSendResult{}, err
	}
	switch provider {
	case "sendgrid":
		return sendGrid(ctx, decorated, key), nil
	case "noop":
		return api.EmailSendResult{Accepted: true, ProviderMessageID: "noop-" + util.UUID()}, nil
	default:
		return rejected("Email provider is unavailable."), nil
	}
}
