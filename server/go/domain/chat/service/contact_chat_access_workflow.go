package service

import (
	"cmp"
	"context"
	"errors"
	"slices"
	"strconv"
	"strings"
	"time"

	changes "github.com/fssrepository/myscoutee-base/server/go/common/config/mongo"
	"github.com/fssrepository/myscoutee-base/server/go/common/util"
	accounts "github.com/fssrepository/myscoutee-base/server/go/domain/accounts/service"
	"github.com/fssrepository/myscoutee-base/server/go/domain/chat/api"
	"github.com/fssrepository/myscoutee-base/server/go/domain/chat/dto"
	"github.com/fssrepository/myscoutee-base/server/go/domain/chat/mapper"
	repo "github.com/fssrepository/myscoutee-base/server/go/domain/chat/repository"
	notify "github.com/fssrepository/myscoutee-base/server/go/domain/notifications/api"
	jobs "github.com/fssrepository/myscoutee-base/server/go/domain/notifications/service"
	"go.mongodb.org/mongo-driver/v2/bson"
	"go.mongodb.org/mongo-driver/v2/mongo"
)

func (c Chats) ChangeChatAccess(ctx context.Context, actor, target string, cmd dto.ContactChatAccessCommand) int {
	if actor == "" || actor == "anonymousUser" {
		return 401
	}
	target = strings.TrimSpace(target)
	users, err := contactUsers(ctx, c.DB, []string{actor, target})
	if err != nil {
		return 503
	}
	owner, peer := users[actor], users[target]
	if target == "" || target == actor || owner == nil {
		return 404
	}
	if cmd.Action == "block" || cmd.Action == "unblock" {
		status := c.setPersonalBlock(ctx, owner, peer, target, cmd.Action == "block")
		if status != 200 {
			return status
		}
		hidden := cmd.Action == "block" || slices.Contains(accounts.ProfileStrings(peer["blockedUserIds"]), actor)
		for _, pair := range [][2]string{{cmp.Or(mapper.Text(owner, "accountUserId"), actor), target}, {cmp.Or(mapper.Text(peer, "accountUserId"), target), actor}} {
			inbox := jobs.Inbox{DB: c.DB, Recipient: pair[0]}
			if err := inbox.SetSenderHidden(ctx, pair[1], hidden); err != nil {
				return 503
			}
		}
		if c.RefreshContactCounts != nil {
			if err := c.RefreshContactCounts(ctx, c.DB, actor, target); err != nil {
				return 503
			}
		}
		return status
	}
	if !availablePeer(owner, peer) {
		return 404
	}
	if cmd.GroupChatID != "" && strings.TrimSpace(cmd.Action) == "request" {
		return 400
	}
	box := jobs.Outbox{DB: c.DB, Demo: c.Demo, Firebase: c.Firebase, Routing: c.Notifications}
	return changeChatAccess(ctx, box, actor, target, owner, cmd)
}

func InviteChatMembers(ctx context.Context, box jobs.Outbox, actor, room string, recipients []string, message string) ([]string, bson.M, int) {
	ids := util.DistinctIDs(recipients)
	if actor == "" || actor == "anonymousUser" {
		return nil, nil, 401
	}
	if strings.TrimSpace(room) == "" || len(ids) < 2 || len(ids) > 100 {
		return nil, nil, 400
	}
	id := "c-group-" + util.NameUUID(actor+"\n"+room)
	users, status := RequestRoomMembers(ctx, box, actor, id, nil, ids, message)
	if status != 200 {
		return nil, nil, status
	}
	row, err := (Directory{DB: box.DB}).FindByOwnerUserIDAndChatID(ctx, actor, id)
	if err != nil || row == nil {
		return nil, nil, 503
	}
	return ids, mapper.Chat(row, users, users[actor], true), 200
}

// RequestRoomMembers is used after authenticating the creator or checking existing membership.
func RequestRoomMembers(ctx context.Context, box jobs.Outbox, actor, room string, members, ids []string, message string) (map[string]bson.M, int) {
	users, err := contactUsers(ctx, box.DB, append(append([]string{actor}, members...), ids...))
	if err != nil {
		return nil, 503
	}
	owner := users[actor]
	for _, id := range ids {
		if id == actor || !availablePeer(owner, users[id]) {
			return nil, 404
		}
	}
	if roomBlockConflict(users, ids) {
		return nil, 404
	}
	cmd := dto.ContactChatAccessCommand{Action: "request", Message: message, GroupChatID: room}
	for _, id := range ids {
		if status := changeChatAccess(ctx, box, actor, id, owner, cmd); status != 200 {
			return nil, status
		}
	}
	return users, 200
}

// Existing members may already share a room despite a block. Check only
// pairs involving someone being added, including two new invitees.
func roomBlockConflict(users map[string]bson.M, additions []string) bool {
	joining := make(map[string]bool, len(additions))
	for _, id := range additions {
		joining[id] = true
	}
	for id, user := range users {
		for _, blocked := range accounts.ProfileStrings(user["blockedUserIds"]) {
			if users[blocked] != nil && (joining[id] || joining[blocked]) {
				return true
			}
		}
	}
	return false
}

func changeChatAccess(ctx context.Context, box jobs.Outbox, actor, target string, owner bson.M, cmd dto.ContactChatAccessCommand) int {
	left, right := orderedPair(actor, target)
	id := pairKey(left, right)
	if cmd.GroupChatID != "" {
		id = cmd.GroupChatID + ":" + id
	}
	pending, err := repo.PendingContacts(ctx, box.DB, id)
	if err != nil {
		return 503
	}
	for _, op := range pending {
		if status := processContact(ctx, box, op); status != 200 {
			return status
		}
	}
	current, err := (Permissions{DB: box.DB}).ByID(ctx, id)
	if err != nil {
		return 503
	}
	if current != nil && current.EventID != "" {
		return 409
	}
	draft := api.Change{GroupChatID: cmd.GroupChatID, ID: id, LeftUserID: left, RightUserID: right}
	previousStatus := ""
	if current != nil {
		draft.Version = current.Version
		previousStatus = current.Status
	}
	now := util.ISO(time.Now())
	action := strings.TrimSpace(cmd.Action)
	switch action {
	case "request":
		if current != nil && current.Status != "rejected" && current.Status != "archived" {
			return 200
		}
		draft.Message = strings.TrimSpace(cmd.Message)
		if util.Length(draft.Message) > 160 {
			return 400
		}
		draft.RequestedBy, draft.Status, draft.RequestedAtISO = actor, "pending", now
	case "approve", "reject":
		if current == nil || current.RequestedBy == actor || current.GroupChatID != cmd.GroupChatID {
			return 403
		}
		draft.Status = "approved"
		if action == "reject" {
			draft.Status = "rejected"
		}
		if current.Status == draft.Status {
			return 200
		}
		if current.Status != "pending" || current.Version == nil || cmd.Version == nil || *current.Version != *cmd.Version {
			return 409
		}
		draft.Message = current.Message
		draft.RequestedBy, draft.RequestedAtISO, draft.DecidedAtISO = current.RequestedBy, current.RequestedAtISO, &now
	default:
		return 400
	}
	op, err := repo.AcceptContact(ctx, box.DB, actor, target, owner["workspaceGroupId"], previousStatus, draft)
	if errors.Is(err, repo.ErrContactConflict) || mongo.IsDuplicateKeyError(err) {
		return 409
	}
	if err != nil {
		return 503
	}
	return processContact(ctx, box, *op)
}

func processContact(ctx context.Context, box jobs.Outbox, candidate repo.ContactOperation) int {
	if candidate.State == "complete" {
		return 200
	}
	if candidate.State != "pending" {
		return 409
	}
	op, err := repo.ClaimContact(ctx, box.DB, candidate.ID)
	if err != nil || op == nil {
		return 503
	}
	if op.State == "complete" {
		return 200
	}
	status := applyContact(ctx, box, op)
	if op.Finish(ctx, box.DB, status) != nil {
		return 503
	}
	return status
}
func applyContact(ctx context.Context, box jobs.Outbox, op *repo.ContactOperation) int {
	if op.Receipt == nil {
		ids := []string{op.Actor, op.Target}
		var expand bool
		if op.Change.Status == "approved" {
			// A direct room can grow before its first recipient accepts.
			id := op.Change.GroupChatID
			if id == "" {
				id = requestRoomID(op.Change.LeftUserID, op.Change.RightUserID, op.Change.Version, true)
			}
			room, err := (Directory{DB: box.DB}).FindByOwnerUserIDAndChatID(ctx, op.Change.RequestedBy, id)
			if err != nil {
				return 503
			}
			if room == nil || room.ChannelType != "contact" {
				return 409
			}
			expand = op.Change.GroupChatID != "" && !room.ContactGroup
			ids = append(ids, room.MemberIDs...)
		}
		users, err := contactUsers(ctx, box.DB, ids)
		if err != nil {
			return 503
		}
		owner, peer := users[op.Actor], users[op.Target]
		if accounts.PersonalBlockBetween(owner, peer) || op.Change.Status == "approved" && roomBlockConflict(users, []string{op.Actor}) {
			return 409
		}
		if !availablePeer(owner, peer) || !availablePeer(peer, owner) || owner["workspaceGroupId"] != op.Group() {
			return 503
		}
		change := op.Change
		change.ID = op.PairID
		saved, err := (Permissions{DB: box.DB}).Save(ctx, change)
		if errors.Is(err, ErrConflict) || mongo.IsDuplicateKeyError(err) {
			return 409
		}
		if err != nil {
			return 503
		}
		change.Version = saved.Version
		if expand {
			// Only the first accepted invitation converts the direct room.
			filter := bson.M{"id": change.GroupChatID, "contactGroup": bson.M{"$ne": true}, "archivedAtIso": nil}
			fields := bson.M{"contactGroup": true, "groupCreatedBy": change.RequestedBy, "groupCreatedAtIso": change.DecidedAtISO}
			if _, err = box.DB.Collection(api.ChatCollection).UpdateMany(ctx, filter, bson.M{"$set": fields}); err != nil {
				return 503
			}
		}
		if err = (Directory{DB: box.DB}).applyChatInvitation(ctx, change, users); err != nil {
			return 503
		}
		if err = op.Remember(ctx, box.DB, change); err != nil {
			return 503
		}
		op.Receipt = &change
	}
	receipt := op.Receipt
	if err := op.ApplyAccounts(ctx, box.DB, *receipt); err != nil {
		return 503
	}
	status := receipt.Status
	if status == "pending" {
		status = "requested"
	}
	kind := "contact-chat-" + status
	message := "notification.kind." + kind + ".message"
	box.Group = ""
	if op.Workspace != nil {
		box.Group = *op.Workspace
	}
	_, err := box.EnqueueOnce(ctx, "contact-access:"+op.ID, notify.NotificationIntent{
		Type: kind, EntityType: "contact", EntityID: op.PairID, RecipientScope: "users", RecipientUserIDs: []string{op.Target},
		Body: message, Tag: kind + "-" + op.PairID, CreatedUser: op.Actor,
		Payload: map[string]string{"notification_message_key": message, "senderUserId": op.Actor, "contactUserId": op.Actor, "requestVersion": strconv.FormatInt(*receipt.Version, 10)},
	})
	if err != nil {
		return 503
	}
	return 200
}

func WatchContactAccess(stream *changes.Changes, box jobs.Outbox) {
	stream.Watch(contactSubscription(box))
}

func contactSubscription(box jobs.Outbox) changes.Subscription {
	return changes.Subscription{Name: "contact-access", Collections: []string{repo.ContactOperations}, Fields: []string{"state", "nextAttemptAt", "leaseUntil"}, Run: func(ctx context.Context) (time.Time, error) {
		ops, err := repo.PendingContacts(ctx, box.DB, "")
		if err != nil {
			return time.Time{}, err
		}
		for _, op := range ops {
			processContact(ctx, box, op)
		}
		return repo.NextContact(ctx, box.DB)
	}}
}
