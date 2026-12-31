package service

import (
	"context"
	"encoding/json"
	"log"
	"slices"
	"time"

	"go.mongodb.org/mongo-driver/v2/bson"
	"go.mongodb.org/mongo-driver/v2/mongo/options"

	store "github.com/fssrepository/myscoutee-base/server/go/common/mongo"
	accounts "github.com/fssrepository/myscoutee-base/server/go/domain/accounts/service"
	"github.com/fssrepository/myscoutee-base/server/go/domain/chat/api"
	"github.com/fssrepository/myscoutee-base/server/go/domain/chat/document"
	"github.com/fssrepository/myscoutee-base/server/go/domain/chat/mapper"
)

const chatStream = "activities:chat:messages"

// Keep one stream entry. Only readers affected by a block need their
// own rendering of the message, using the same mapper as history.
func (c Chats) messageEvent(m *document.ChatMessage, profiles map[string]bson.M, messageIDs, activeMembers []string) bson.M {
	event := mapper.Message(m, "", profiles, c.SystemText)
	delete(event, "mine")
	event["type"], event["chatId"] = "message", m.ChatID
	views := bson.M{}
	for id, user := range profiles {
		for _, blocked := range accounts.ProfileStrings(user["blockedUserIds"]) {
			if profiles[blocked] == nil {
				continue
			}
			if views[id] == nil && slices.Contains(messageIDs, blocked) {
				views[id] = mapper.Message(m, id, profiles, c.SystemText, activeMembers...)
			}
			if views[blocked] == nil && slices.Contains(messageIDs, id) {
				views[blocked] = mapper.Message(m, blocked, profiles, c.SystemText, activeMembers...)
			}
		}
	}
	if len(views) > 0 {
		event["viewerMessages"] = views
	}
	return event
}

func roomRecipients(rooms []api.Chat) bson.M {
	recipients := bson.M{}
	for _, room := range rooms {
		recipients[room.OwnerUserID] = true
	}
	return recipients
}

// Read and typing events carry identity but no message content. Check
// both directions in one query even when the socket predates the block.
func (c Chats) activityRecipients(ctx context.Context, rooms []api.Chat, sender string) (bson.M, error) {
	recipients := roomRecipients(rooms)
	if len(rooms) == 0 || (rooms[0].ChannelType == "contact" && !rooms[0].ContactGroup && len(rooms) <= 2) {
		// Require already checked the two direct profiles.
		return recipients, nil
	}
	ids := make([]string, 0, len(rooms))
	for id := range recipients {
		ids = append(ids, id)
	}
	rows, err := store.Find[bson.M](ctx, c.DB.Collection("users"),
		bson.M{"$or": bson.A{bson.M{"userId": sender}, bson.M{"userId": bson.M{"$in": ids}, "blockedUserIds": sender}}},
		options.Find().SetProjection(bson.M{"userId": 1, "blockedUserIds": 1}))
	if err != nil {
		return nil, err
	}
	for _, user := range rows {
		id := mapper.Text(user, "userId")
		if id == sender {
			for _, blocked := range accounts.ProfileStrings(user["blockedUserIds"]) {
				delete(recipients, blocked)
			}
		} else {
			delete(recipients, id)
		}
	}
	return recipients, nil
}

func (c Chats) publish(ctx context.Context, event bson.M, rooms []api.Chat) {
	if event["type"] == "typing" || event["type"] == "read" {
		recipients, err := c.activityRecipients(ctx, rooms, mapper.Text(event, "senderId"))
		if err != nil {
			return
		}
		event["recipientIds"] = recipients
	} else if len(rooms) > 0 && rooms[0].ChannelType == "contact" {
		event["recipientIds"] = roomRecipients(rooms)
	}
	publishEvent(ctx, c.Redis, event, c.Demo)
}

type streamWriter interface {
	AppendSessionPayload(context.Context, string, string, bool) error
	TrimByAge(context.Context, string, time.Duration) error
}

func publishEvent(ctx context.Context, stream streamWriter, event bson.M, demo bool) {
	raw, err := json.Marshal(event)
	if err == nil {
		err = stream.AppendSessionPayload(ctx, chatStream, string(raw), demo)
	}
	if err == nil {
		err = stream.TrimByAge(ctx, chatStream, 30*24*time.Hour)
	}
	if err != nil {
		log.Printf("Unable to publish chat stream event for chat %s.", event["chatId"])
	}
}
