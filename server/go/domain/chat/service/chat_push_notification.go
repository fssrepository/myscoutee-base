package service

import (
	"cmp"
	"context"
	"net/url"
	"strconv"
	"strings"
	"unicode/utf16"

	"go.mongodb.org/mongo-driver/v2/bson"

	"github.com/fssrepository/myscoutee-base/server/go/common/util"
	accounts "github.com/fssrepository/myscoutee-base/server/go/domain/accounts/service"
	"github.com/fssrepository/myscoutee-base/server/go/domain/chat/api"
	"github.com/fssrepository/myscoutee-base/server/go/domain/chat/mapper"
	notify "github.com/fssrepository/myscoutee-base/server/go/domain/notifications/api"
	notifications "github.com/fssrepository/myscoutee-base/server/go/domain/notifications/service"
)

func (c Chats) notifyRecipients(ctx context.Context, records []api.Chat, id string, dto bson.M, profiles map[string]bson.M, members []string) error {
	if len(records) == 0 || strings.EqualFold(mapper.Text(dto, "senderGender"), "system") {
		return nil
	}
	sender := mapper.Text(dto, "senderId")
	var recipients []string
	for _, member := range members {
		if member != sender && !accounts.PersonalBlockBetween(profiles[sender], profiles[member]) && !c.Sessions.Connected(c.Demo, id, member) {
			recipients = append(recipients, member)
		}
	}
	if len(recipients) == 0 {
		return nil
	}
	outbox := notifications.Outbox{Routing: c.Notifications, DB: c.DB, Demo: c.Demo, Firebase: c.Firebase}
	_, err := outbox.Enqueue(ctx, chatNotification(records[0].Title, id, dto, recipients))
	return err
}

func chatNotification(roomTitle, id string, dto bson.M, recipients []string) notify.NotificationIntent {
	sender, name, text, key := mapper.Text(dto, "senderId"), mapper.Text(dto, "senderName"), mapper.Text(dto, "text"), mapper.Text(dto, "id")
	title := cmp.Or(strings.TrimSpace(roomTitle), name, "Chat")
	preview := text
	if units := utf16.Encode([]rune(text)); len(units) > 140 {
		preview = string(utf16.Decode(units[:137])) + "..."
	}
	body := preview
	switch {
	case name != "" && preview != "":
		body = name + ": " + preview
	case name != "":
		body = name + " sent a message."
	case preview == "":
		body = "New chat message"
	}
	payload := map[string]string{"chatId": id, "messageId": key, "senderId": sender, "senderName": name, "chatTitle": title, "text": text}
	if instant := util.ParseInstant(mapper.Text(dto, "sentAtIso")); instant != nil && instant.UnixMilli() > 0 {
		payload["timestampMillis"] = strconv.FormatInt(instant.UnixMilli(), 10)
	}
	return notify.NotificationIntent{Type: "chat-message", EntityType: "chat", EntityID: id, RecipientScope: "chat-members", RecipientUserIDs: recipients, Title: title, Body: body, ClickURL: "/game?chatId=" + url.QueryEscape(id) + "&messageId=" + url.QueryEscape(key), IconURL: mapper.Text(dto, "senderImageUrl"), Tag: "chat-" + id, Payload: payload, CreatedUser: sender}
}
