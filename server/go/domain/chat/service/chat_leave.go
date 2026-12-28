package service

import (
	"context"
	"slices"
	"time"

	store "github.com/fssrepository/myscoutee-base/server/go/common/mongo"
	"github.com/fssrepository/myscoutee-base/server/go/common/util"
	"github.com/fssrepository/myscoutee-base/server/go/domain/chat/api"
	"github.com/fssrepository/myscoutee-base/server/go/domain/chat/document"
	"github.com/fssrepository/myscoutee-base/server/go/domain/chat/mapper"
	"go.mongodb.org/mongo-driver/v2/bson"
	"go.mongodb.org/mongo-driver/v2/mongo/options"
)

// LeaveChat changes only the authenticated account's membership in a standalone room.
func (c Chats) LeaveChat(ctx context.Context, id string) (bson.M, int) {
	actor := mapper.Text(c.Profile, "accountUserId")
	if actor == "" {
		actor = mapper.Text(c.Profile, "userId")
	}
	if actor == "" {
		return nil, 401
	}
	rooms := c.DB.Collection(api.ChatCollection)
	room, err := store.One[api.Chat](rooms.FindOne(ctx, bson.M{"id": id, "ownerUserId": actor, "channelType": "contact"}))
	if err != nil {
		return nil, 503
	}
	if room == nil || !slices.Contains(room.MemberIDs, actor) {
		return nil, 404
	}
	if room.ArchivedAtISO == "" {
		now := util.ISO(time.Now())
		if err := c.retireRoomAccess(ctx, room, now); err != nil {
			return nil, 503
		}
		if err := c.DepartMember(ctx, room, now); err != nil {
			return nil, 503
		}
	}
	return c.StoredChatCounters(ctx, actor)
}

// DepartMember updates the remaining participants before freezing the departing copy.
func (c Chats) DepartMember(ctx context.Context, room *api.Chat, now string) error {
	actor := room.OwnerUserID
	filter := bson.M{"id": room.ChatID, "ownerUserId": bson.M{"$ne": actor}, "memberIds": actor, "archivedAtIso": nil}
	update := bson.M{"$pull": bson.M{"memberIds": actor}, "$inc": bson.M{"revision": 1}}
	if _, err := c.DB.Collection(api.ChatCollection).UpdateMany(ctx, filter, update); err != nil {
		return err
	}
	return c.ArchiveMember(ctx, room, now)
}

func (c Chats) StoredChatCounters(ctx context.Context, actor string) (bson.M, int) {
	var user bson.M
	if err := c.DB.Collection("users").FindOne(ctx, bson.M{"userId": actor},
		options.FindOne().SetProjection(bson.M{"activities": 1})).Decode(&user); err != nil {
		return nil, 503
	}
	menu := c.menu(user)
	return bson.M{"chats": menu["chats"], "chatCounters": menu["chat"]}, 200
}

func (c Chats) retireRoomAccess(ctx context.Context, room *api.Chat, now string) error {
	actor := room.OwnerUserID
	ids := bson.A{}
	for _, peer := range slices.Concat(room.MemberIDs, room.PendingMemberIDs) {
		if peer == actor {
			continue
		}
		id := PairID(actor, peer)
		if room.ContactGroup {
			ids = append(ids, room.ChatID+":"+id)
		}
		ids = append(ids, id)
	}
	if len(ids) == 0 {
		return nil
	}
	records, err := store.Find[document.ContactChatAccess](ctx, c.DB.Collection(document.ContactChatAccessCollection),
		bson.M{"_id": bson.M{"$in": ids}, "status": bson.M{"$in": bson.A{"approved", "pending"}}})
	if err != nil {
		return err
	}
	for _, r := range records {
		id := r.GroupChatID
		if id == "" {
			id = requestRoomID(r.LeftUserID, r.RightUserID, r.Version, r.Status == "pending")
		}
		if id != room.ChatID || r.Status == "pending" && r.RequestedBy != actor {
			continue
		}
		target := r.LeftUserID
		if target == actor {
			target = r.RightUserID
		}
		if err := c.retireAccess(ctx, r, actor, target, now); err != nil {
			return err
		}
	}
	return nil
}
