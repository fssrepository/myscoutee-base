package service

import (
	"cmp"
	"context"
	"slices"
	"strconv"
	"strings"
	"time"

	"go.mongodb.org/mongo-driver/v2/bson"
	"go.mongodb.org/mongo-driver/v2/mongo"

	store "github.com/fssrepository/myscoutee-base/server/go/common/mongo"
	"github.com/fssrepository/myscoutee-base/server/go/common/util"
	"github.com/fssrepository/myscoutee-base/server/go/domain/chat/api"
	"github.com/fssrepository/myscoutee-base/server/go/domain/chat/document"
	"github.com/fssrepository/myscoutee-base/server/go/domain/chat/mapper"
	"github.com/fssrepository/myscoutee-base/server/go/domain/chat/repository"
	notifications "github.com/fssrepository/myscoutee-base/server/go/domain/notifications/service"
)

func (c Chats) Messages(ctx context.Context, id, cursor, target string, limit int64, markViewed bool) (bson.M, int) {
	snapshot, status := c.Require(ctx, id)
	if status != 200 {
		return nil, status
	}
	viewer := mapper.Text(snapshot.Actor, "userId")
	id = snapshot.Viewer.ChatID
	limit = min(100, max(1, limit))
	cursor, target = strings.TrimSpace(cursor), strings.TrimSpace(target)
	start, err := strconv.ParseInt(cursor, 10, 32)
	if err != nil || start < 0 {
		start = 0
	}
	if target != "" {
		m, err := repository.Message(ctx, c.DB, id, target)
		if err != nil {
			return nil, 503
		}
		if m == nil {
			return nil, 404
		}
		if cursor == "" {
			newer, err := repository.MessagesAfter(ctx, c.DB, id, m.SentAtISO, m.ID)
			if err != nil {
				return nil, 503
			}
			start = newer / limit * limit
		}
	}
	total, err := repository.MessageCount(ctx, c.DB, id)
	if err != nil {
		return nil, 503
	}
	result := bson.M{"items": bson.A{}, "total": total, "nextCursor": nil, "read": nil}
	if start < total {
		messages, err := repository.MessagePage(ctx, c.DB, id, start, limit)
		if err != nil {
			return nil, 503
		}
		if markViewed {
			read, err := c.markRead(ctx, snapshot, messages, target, start == 0 && target == "")
			if err != nil {
				return nil, 503
			}
			if read != nil {
				result["read"] = read
			}
		}
		profiles, err := c.Profiles(ctx, mapper.ProfileIDs(messages))
		if err != nil {
			return nil, 503
		}
		items := make([]bson.M, len(messages))
		for i := range messages {
			items[i] = mapper.Message(&messages[i], viewer, profiles, c.SystemText)
		}
		result["items"] = items
		if next := start + int64(len(messages)); next < total {
			result["nextCursor"] = strconv.FormatInt(next, 10)
		}
	}
	unread, err := (notifications.Inbox{DB: c.DB, Recipient: viewer}).Unread(ctx)
	if err != nil {
		return nil, 503
	}
	result["notificationUnread"] = min(unread, 2147483647)
	return result, 200
}

func (c Chats) AdjustCounters(ctx context.Context, chat *api.Chat, delta int32) error {
	if delta == 0 || chat.OwnerUserID == "" {
		return nil
	}
	_, err := c.DB.Collection("users").UpdateOne(ctx, bson.M{"userId": chat.OwnerUserID}, c.counterUpdate(chat, delta))
	return err
}

func (c Chats) counterUpdate(chat *api.Chat, delta int32) bson.M {
	field := ""
	switch chat.ChannelType {
	case "contact":
		field = "contacts"
	case "appSupport", "supportCase":
		field = "appSupport"
	default:
		for name, channel := range c.Channels {
			if channel == chat.ChannelType {
				field = name
				break
			}
		}
	}
	inc := bson.M{"activities.chats": delta, "activities.chat.all": delta}
	if field != "" {
		inc["activities.chat."+field] = delta
	}
	return bson.M{"$inc": inc}
}

// Use the previous stored count so concurrent readers cannot debit the same messages twice.
func (c Chats) reduceUnread(ctx context.Context, chat *api.Chat, viewer string, count int32, whole bool) (int32, error) {
	if chat.OwnerUserID != viewer {
		return 0, nil
	}
	before := mapper.Unread(chat)
	if !whole && count == 0 {
		return before, nil
	}
	var remaining any = 0
	if !whole {
		remaining = bson.M{"$max": bson.A{0, bson.M{"$subtract": bson.A{"$unread", count}}}}
	}
	revision := bson.M{"$add": bson.A{bson.M{"$max": bson.A{int64(1), "$revision"}}, int64(1)}}
	filter := bson.M{"id": chat.ChatID, "ownerUserId": viewer, "unread": bson.M{"$gt": 0}}
	update := mongo.Pipeline{bson.D{{Key: "$set", Value: bson.M{"unread": remaining, "revision": revision}}}}
	old, err := store.One[api.Chat](c.DB.Collection(api.ChatCollection).FindOneAndUpdate(ctx, filter, update))
	if err != nil || old == nil {
		return 0, err
	}
	before = mapper.Unread(old)
	after := max(0, before-count)
	if whole {
		after = 0
	}
	return after, c.AdjustCounters(ctx, old, after-before)
}

func unreadMessage(id, viewer string) bson.M {
	return bson.M{"chatId": id, "senderAvatar.id": bson.M{"$ne": viewer}, "messageReadByUserIds": bson.M{"$ne": viewer}, "deletedAtIso": bson.M{"$in": bson.A{nil, ""}}}
}

func (c Chats) markRead(ctx context.Context, snapshot Snapshot, messages []document.ChatMessage, target string, whole bool) (bson.M, error) {
	u := snapshot.Actor
	viewer := mapper.Text(u, "userId")
	id := snapshot.Viewer.ChatID
	inbox := notifications.Inbox{DB: c.DB, Recipient: cmp.Or(mapper.Text(u, "accountUserId"), viewer)}
	if c.Notifications.InboxAccounts != nil {
		inbox.Accounts = c.Notifications.InboxAccounts(c.Demo)
	}
	now := util.ISO(time.Now())
	if whole {
		if err := inbox.MarkChatRead(ctx, id, nil); err != nil {
			return nil, err
		}
	}
	initials := cmp.Or(mapper.Text(u, "initials"), mapper.MessageInitials(cmp.Or(mapper.Text(u, "name"), viewer)))
	reader := document.ChatReadAvatarRecord{ID: viewer, Initials: initials, Gender: mapper.Gender(mapper.Text(u, "gender"))}
	rows := c.DB.Collection(document.ChatMessageCollection)
	update := bson.M{"$addToSet": bson.M{"readBy": reader, "messageReadByUserIds": viewer}}
	ids := []string{}
	for i := range messages {
		m := &messages[i]
		key := strings.TrimSpace(m.ID)
		if key == "" || (target != "" && target != key) || strings.TrimSpace(m.DeletedAtISO) != "" || (m.SenderAvatar != nil && strings.TrimSpace(m.SenderAvatar.ID) == viewer) || slices.ContainsFunc(m.ReadBy, func(r document.ChatReadAvatarRecord) bool { return strings.TrimSpace(r.ID) == viewer }) {
			continue
		}
		if !whole {
			filter := unreadMessage(id, viewer)
			filter["id"] = key
			result, err := rows.UpdateOne(ctx, filter, update)
			if err != nil {
				return nil, err
			}
			if result.ModifiedCount == 0 {
				continue
			}
			m.ReadBy = append(m.ReadBy, reader)
			m.MessageReadByUserIDs = append(m.MessageReadByUserIDs, viewer)
		}
		ids = append(ids, key)
	}
	if whole {
		previous := snapshot.Viewer.OwnerUserID == viewer && mapper.Unread(snapshot.Viewer) > 0
		if !previous && len(ids) == 0 {
			return nil, nil
		}
		result, err := rows.UpdateMany(ctx, unreadMessage(id, viewer), update)
		if err != nil {
			return nil, err
		}
		if result.ModifiedCount == 0 && !previous {
			return nil, nil
		}
	} else if len(ids) == 0 {
		return nil, nil
	}
	unread, err := c.reduceUnread(ctx, snapshot.Viewer, viewer, int32(len(ids)), whole)
	if err != nil {
		return nil, err
	}
	if !whole {
		if err := inbox.MarkChatRead(ctx, id, ids); err != nil {
			return nil, err
		}
	}
	avatar := mapper.Avatar(viewer, reader.Initials, reader.Gender, u)
	if len(ids) > 0 {
		c.publish(ctx, bson.M{"type": "read", "chatId": id, "senderId": viewer, "senderInitials": avatar["initials"], "senderGender": avatar["gender"], "senderImageUrl": avatar["imageUrl"], "messageIds": ids, "readAtIso": now, "unread": unread})
	}
	return bson.M{"userId": viewer, "userInitials": avatar["initials"], "userGender": avatar["gender"], "userImageUrl": avatar["imageUrl"], "messageIds": ids, "readAtIso": now, "unread": unread}, nil
}
