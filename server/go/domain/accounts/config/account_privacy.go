package config

import (
	"context"
	support "github.com/fssrepository/myscoutee-base/server/go/common/transport"
	"github.com/fssrepository/myscoutee-base/server/go/domain/accounts/service"
	chat "github.com/fssrepository/myscoutee-base/server/go/domain/chat/transport"
	help "github.com/fssrepository/myscoutee-base/server/go/domain/help/transport"
	notifications "github.com/fssrepository/myscoutee-base/server/go/domain/notifications/transport"
)

func AccountPrivacy() (*service.PurgeActions, error) {
	chats, err := chat.ChatPrivacy.Client()
	if err != nil {
		return nil, err
	}
	notices, err := notifications.NotificationPrivacy.Client()
	if err != nil {
		return nil, err
	}
	documents, err := help.HelpPrivacy.Client()
	if err != nil {
		return nil, err
	}
	bind := func(client *support.Client, op support.PrivacyAction) service.PurgeAction {
		return func(ctx context.Context, p *service.PurgeContext) error {
			return op.Run(ctx, client.For(p.Storage.Demo), p.Group, p.Job.UserID)
		}
	}
	return &service.PurgeActions{
		Chat:     bind(chats, chat.PurgeUserChatActivity),
		Delivery: bind(notices, notifications.PurgeDeliveryData),
		Rules:    bind(notices, notifications.AnonymizeRuleAuthors),
		Help:     bind(documents, help.AnonymizeAuthors),
	}, nil
}
