package service

import (
	"cmp"
	"context"
	"slices"
	"strings"
	"time"

	store "github.com/fssrepository/myscoutee-base/server/go/common/mongo"
	"github.com/fssrepository/myscoutee-base/server/go/common/util"
	accounts "github.com/fssrepository/myscoutee-base/server/go/domain/accounts/service"
	"github.com/fssrepository/myscoutee-base/server/go/domain/chat/api"
	"github.com/fssrepository/myscoutee-base/server/go/domain/chat/document"
	"github.com/fssrepository/myscoutee-base/server/go/domain/chat/dto"
	"github.com/fssrepository/myscoutee-base/server/go/domain/chat/mapper"
	"go.mongodb.org/mongo-driver/v2/bson"
	"go.mongodb.org/mongo-driver/v2/mongo"
	"go.mongodb.org/mongo-driver/v2/mongo/options"
)

func chatContact(peer bson.M, requested string, decided *string) dto.NavigatorContact {
	id := mapper.Text(peer, "userId")
	updated := requested
	if decided != nil {
		updated = *decided
	}
	images, _ := peer["images"].(bson.A)
	var image string
	if len(images) > 0 {
		image, _ = images[0].(string)
	}
	gender := "man"
	if mapper.Text(peer, "gender") == "woman" {
		gender = "woman"
	}
	return dto.NavigatorContact{ID: id, UserID: id, Name: cmp.Or(mapper.Text(peer, "name"), "Contact"), Initials: mapper.Text(peer, "initials"), Gender: gender, City: mapper.Text(peer, "city"), AvatarURL: image, CreatedAtISO: requested, UpdatedAtISO: updated, Methods: []dto.NavigatorContactMethod{}}
}

func contactUsers(ctx context.Context, db *mongo.Database, ids []string) (map[string]bson.M, error) {
	rows, err := store.Find[bson.M](ctx, db.Collection("users"), bson.M{"userId": bson.M{"$in": util.DistinctIDs(ids)}}, options.Find().SetProjection(bson.M{"userId": 1, "accountUserId": 1, "workspaceGroupId": 1, "profileStatus": 1, "deletedAtIso": 1, "initials": 1, "name": 1, "gender": 1, "city": 1, "images": 1, "contactRequestsPending": 1, "blockedUserIds": 1}))
	users := map[string]bson.M{}
	for _, row := range rows {
		users[mapper.Text(row, "userId")] = row
	}
	return users, err
}
func availablePeer(owner, peer bson.M) bool {
	return owner != nil && peer != nil && mapper.Text(peer, "deletedAtIso") == "" && !strings.EqualFold(mapper.Text(peer, "profileStatus"), "deleted") && owner["workspaceGroupId"] == peer["workspaceGroupId"] && !accounts.PersonalBlockBetween(owner, peer)
}

func ChatAccessSnapshot(ctx context.Context, db *mongo.Database, id, peerID, groupChatID string) (dto.ContactChatAccessSnapshot, int) {
	result := dto.ContactChatAccessSnapshot{Records: []dto.ContactChatAccess{}, Contacts: []dto.NavigatorContact{}}
	if id == "" || id == "anonymousUser" {
		return result, 401
	}
	records, err := (Permissions{DB: db}).ForUser(ctx, id)
	if err != nil {
		return result, 503
	}
	now := time.Now().UnixMilli()
	records = slices.DeleteFunc(records, func(r document.ContactChatAccess) bool {
		return r.Status == "archived" || r.EventID != "" && (r.RightUserID != id || r.Status != "pending" ||
			r.ExpiresAtISO != "" && util.SortableDate(r.ExpiresAtISO) <= now)
	})
	ids := []string{id}
	for _, r := range records {
		ids = append(ids, r.LeftUserID, r.RightUserID)
	}
	users, err := contactUsers(ctx, db, ids)
	if err != nil {
		return result, 503
	}
	owner := users[id]
	for _, r := range records {
		peer := users[r.LeftUserID]
		if r.LeftUserID == id {
			peer = users[r.RightUserID]
		}
		if !availablePeer(owner, peer) {
			continue
		}
		if r.EventID == "" && peerID != "" && mapper.Text(peer, "userId") == peerID && r.GroupChatID == groupChatID && api.ContactBucket(r.Status, r.RequestedBy, id) == "chats" {
			var chat *api.Chat
			directory := Directory{DB: db}
			roomID := groupChatID
			if roomID == "" && r.Status == "pending" {
				roomID = requestRoomID(r.LeftUserID, r.RightUserID, r.Version, true)
			}
			if roomID != "" {
				chat, err = directory.FindByOwnerUserIDAndChatID(ctx, id, roomID)
			} else {
				chat, err = directory.directChat(ctx, id, peerID)
			}
			if err != nil {
				return result, 503
			}
			if chat != nil {
				result.Chat = mapper.Chat(chat, users, users[id], true)
			}
		}
		result.Records = append(result.Records, dto.ContactChatAccess{EventID: r.EventID, Message: r.Message, GroupChatID: r.GroupChatID, ID: string(r.ID), RequestedBy: r.RequestedBy, Status: r.Status, RequestedAtISO: r.RequestedAtISO, DecidedAtISO: r.DecidedAtISO, Version: r.Version, Contact: chatContact(peer, r.RequestedAtISO, r.DecidedAtISO)})
	}
	slices.SortStableFunc(result.Records, func(a, b dto.ContactChatAccess) int { return strings.Compare(b.RequestedAtISO, a.RequestedAtISO) })
	result.PendingCount = accounts.Count(owner["contactRequestsPending"])
	result.BlockedCount = len(accounts.ProfileStrings(owner["blockedUserIds"]))
	return result, 200
}
