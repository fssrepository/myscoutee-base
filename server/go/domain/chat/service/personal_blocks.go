package service

import (
	"context"
	"slices"
	"time"

	store "github.com/fssrepository/myscoutee-base/server/go/common/mongo"
	"github.com/fssrepository/myscoutee-base/server/go/common/util"
	accounts "github.com/fssrepository/myscoutee-base/server/go/domain/accounts/service"
	"github.com/fssrepository/myscoutee-base/server/go/domain/chat/api"
	"github.com/fssrepository/myscoutee-base/server/go/domain/chat/document"
	"github.com/fssrepository/myscoutee-base/server/go/domain/chat/mapper"
	repo "github.com/fssrepository/myscoutee-base/server/go/domain/chat/repository"
	"go.mongodb.org/mongo-driver/v2/bson"
	"go.mongodb.org/mongo-driver/v2/mongo"
	"go.mongodb.org/mongo-driver/v2/mongo/options"
)

// Only the owner writes their block list. Keep the block in force until
// previous direct access has been retired, including on a retried unblock.
func (c Chats) setPersonalBlock(ctx context.Context, owner, peer bson.M, target string, block bool) int {
	actor := mapper.Text(owner, "userId")
	exists := slices.Contains(accounts.ProfileStrings(owner["blockedUserIds"]), target)
	if !exists && !block {
		return 200
	}
	if !exists && (peer == nil || owner["workspaceGroupId"] != peer["workspaceGroupId"]) {
		return 404
	}
	users := c.DB.Collection("users")
	filter := bson.M{"userId": actor}
	if block && !exists {
		saved, err := users.UpdateOne(ctx, filter, bson.M{"$addToSet": bson.M{"blockedUserIds": target}})
		if err != nil || saved.MatchedCount != 1 {
			return 503
		}
	}
	if err := c.retirePairAccess(ctx, actor, target); err != nil {
		return 503
	}
	if !block {
		if _, err := users.UpdateOne(ctx, filter, bson.M{"$pull": bson.M{"blockedUserIds": target}}); err != nil {
			return 503
		}
	}
	return 200
}

func (c Chats) retirePairAccess(ctx context.Context, actor, target string) error {
	db := c.DB
	left, right := orderedPair(actor, target)
	records, err := store.Find[document.ContactChatAccess](ctx, db.Collection(document.ChatAccessCollection),
		bson.M{"leftUserId": left, "rightUserId": right, "eventId": bson.M{"$exists": false}, "status": bson.M{"$in": bson.A{"pending", "approved"}}})
	if err != nil {
		return err
	}
	now := util.ISO(time.Now())
	for _, r := range records {
		if r.GroupChatID != "" && r.Status == "approved" {
			continue
		}
		if r.GroupChatID == "" {
			room := requestRoomID(left, right, r.Version, r.Status == "pending")
			if err := c.archiveDirectRoom(ctx, room, actor, target, now); err != nil {
				return err
			}
		}
		if err := c.retireAccess(ctx, r, actor, target, now); err != nil {
			return err
		}
	}
	return nil
}

func (c Chats) retireAccess(ctx context.Context, r document.ContactChatAccess, actor, target, now string) error {
	db := c.DB
	next := api.Change{ID: string(r.ID), LeftUserID: r.LeftUserID, RightUserID: r.RightUserID, GroupChatID: r.GroupChatID, RequestedBy: r.RequestedBy, RequestedAtISO: r.RequestedAtISO, DecidedAtISO: &now, Status: "archived", Version: r.Version}
	// The pending counter is versioned. Retrying this transition cannot debit it twice.
	if r.Status == "pending" {
		if r.GroupChatID != "" {
			invitee := r.LeftUserID
			if invitee == r.RequestedBy {
				invitee = r.RightUserID
			}
			if err := c.removePendingMember(ctx, r.GroupChatID, invitee); err != nil {
				return err
			}
		}
		op := repo.ContactOperation{PairID: next.ID, Actor: actor, Target: target, PreviousStatus: r.Status}
		counter := next
		if r.Version != nil {
			counter.Version = new(*r.Version + 1)
		} else {
			counter.Version = new(int64(0))
		}
		if err := op.ApplyAccounts(ctx, db, counter); err != nil {
			return err
		}
	}
	if _, err := (Permissions{DB: db}).Save(ctx, next); err != nil {
		return err
	}
	return nil
}

func (c Chats) archiveDirectRoom(ctx context.Context, id, actor, target, now string) error {
	pair := []string{actor, target}
	filter := bson.M{"channelType": "contact", "contactGroup": bson.M{"$ne": true}, "archivedAtIso": nil,
		"ownerUserId": actor, "$or": bson.A{bson.M{"id": id}, bson.M{"memberIds": bson.M{"$all": pair, "$size": 2}}}}
	rooms := c.DB.Collection(api.ChatCollection)
	rows, err := store.Find[api.Chat](ctx, rooms, filter)
	if err != nil {
		return err
	}
	// The other member keeps the active copy, its unread count and history.
	// Removing the departed member from its roster also stops delivery on send.
	remaining := bson.M{"ownerUserId": target, "channelType": "contact", "contactGroup": bson.M{"$ne": true},
		"archivedAtIso": nil, "$or": filter["$or"], "memberIds": actor}
	_, err = rooms.UpdateMany(ctx, remaining, bson.M{
		"$pull": bson.M{"memberIds": actor},
		"$set":  bson.M{"title": "", "avatar": "", "lastSenderId": ""},
		"$inc":  bson.M{"revision": 1},
	})
	if err != nil {
		return err
	}
	for i := range rows {
		if err = c.ArchiveMember(ctx, &rows[i], now); err != nil {
			return err
		}
	}
	return err
}

// BlockedPage follows the caller's own block list in insertion order. Missing
// profiles keep a removable entry so totals and cursors stay consistent.
func BlockedPage(ctx context.Context, db *mongo.Database, owner bson.M, q PageQuery) (bson.M, error) {
	ids := accounts.ProfileStrings(owner["blockedUserIds"])
	offset, limit := q.bounds()
	total := int64(len(ids))
	ids = ids[min(offset, total):min(offset+limit, total)]
	items := make([]bson.M, 0, len(ids))
	if len(ids) > 0 {
		rows, err := store.Find[bson.M](ctx, db.Collection("users"), bson.M{"userId": bson.M{"$in": ids}}, options.Find().SetProjection(bson.M{"userId": 1, "name": 1, "initials": 1, "city": 1, "images": bson.M{"$slice": 1}}))
		if err != nil {
			return nil, err
		}
		cards := map[string]bson.M{}
		for _, row := range rows {
			c := chatContact(row, "", nil)
			cards[c.UserID] = bson.M{"id": c.UserID, "name": c.Name, "initials": c.Initials, "city": c.City, "avatarUrl": c.AvatarURL}
		}
		for _, id := range ids {
			card := cards[id]
			if card == nil {
				card = bson.M{"id": id}
			}
			items = append(items, card)
		}
	}
	return page(items, total, offset), nil
}
