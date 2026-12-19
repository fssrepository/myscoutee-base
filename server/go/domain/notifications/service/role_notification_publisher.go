package service

import (
	"context"
	"maps"
	"slices"
	"strings"

	"github.com/fssrepository/myscoutee-base/server/go/common/util"
	"github.com/fssrepository/myscoutee-base/server/go/domain/accounts/repository"
	"github.com/fssrepository/myscoutee-base/server/go/domain/notifications/api"
	"github.com/fssrepository/myscoutee-base/server/go/domain/platform/config"
	platform "github.com/fssrepository/myscoutee-base/server/go/domain/platform/service"
)

type RolePublisher struct {
	Outbox   Outbox
	Config   *config.Runtime
	Settings *platform.Settings
}

type RoleEvent struct {
	Kind, ID, Title, Body       string
	Operators, Admins           bool
	OperatorTarget, AdminTarget string
	Parameters                  map[string]string
}

func (p RolePublisher) Publish(ctx context.Context, e RoleEvent) error {
	if strings.TrimSpace(e.ID) == "" {
		return nil
	}
	var emails []string
	if e.Operators {
		operators := p.Config.OperatorNotificationRecipients()
		for _, email := range append(operators.Users, operators.BootstrapEmail) {
			emails = append(emails, strings.ToLower(strings.TrimSpace(email)))
		}
	}
	if e.Admins {
		emails = append(emails, p.Settings.AdminEmailsAmong(p.Settings.AdminEmails())...)
	}
	recipients, err := repository.RoleRecipients(ctx, p.Outbox.DB, util.DistinctIDs(emails))
	if err != nil {
		return err
	}
	var admins []string
	if e.Admins {
		var selected []string
		for _, user := range recipients {
			selected = append(selected, user.Email)
		}
		admins = p.Settings.AdminEmailsAmong(util.DistinctIDs(selected))
	}
	for _, user := range recipients {
		entity, scope, path, target := "app-admin", "app-admin", "/admin", e.AdminTarget
		if e.Operators && user.Operator {
			entity, scope, path, target = "operator", "app-admin:operator", "/operator", e.OperatorTarget
		} else if !e.Admins || user.Email == "" || !slices.Contains(admins, user.Email) {
			continue
		}
		payload := map[string]string{}
		maps.Copy(payload, e.Parameters)
		payload["notification_title_key"] = "notification.kind." + e.Kind + ".title"
		payload["notification_message_key"] = "notification.kind." + e.Kind + ".message"
		payload["notification_tone"] = "info"
		if target != "" {
			payload["roleTarget"] = target
			path += "?notificationTarget=" + target
		}
		op := "role:" + e.Kind + ":" + e.ID + ":" + user.UserID
		_, err = p.Outbox.EnqueueOnce(ctx, op, api.NotificationIntent{Type: e.Kind, EntityType: entity, EntityID: e.ID, RecipientScope: scope, RecipientUserIDs: []string{user.UserID}, Title: e.Title, Body: e.Body, ClickURL: path, Tag: e.Kind + "-" + e.ID, Payload: payload})
		if err != nil {
			return err
		}
	}
	return nil
}
