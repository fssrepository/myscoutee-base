package service

import (
	"cmp"
	"context"
	"encoding/base64"
	"errors"
	"maps"
	"slices"
	"strconv"
	"strings"
	"time"

	"go.mongodb.org/mongo-driver/v2/bson"
	"go.mongodb.org/mongo-driver/v2/mongo"
	"go.mongodb.org/mongo-driver/v2/mongo/options"

	store "github.com/fssrepository/myscoutee-base/server/go/common/mongo"
	"github.com/fssrepository/myscoutee-base/server/go/common/redis"
	"github.com/fssrepository/myscoutee-base/server/go/common/util"
	accounts "github.com/fssrepository/myscoutee-base/server/go/domain/accounts/service"
	"github.com/fssrepository/myscoutee-base/server/go/domain/chat/api"
	"github.com/fssrepository/myscoutee-base/server/go/domain/chat/document"
	"github.com/fssrepository/myscoutee-base/server/go/domain/chat/dto"
	"github.com/fssrepository/myscoutee-base/server/go/domain/chat/mapper"
	notifications "github.com/fssrepository/myscoutee-base/server/go/domain/notifications/service"
)

type PageDetails struct {
	CanLeave          bool
	Metrics           bson.M
	NavigationContext bson.M
}

type Presentation struct {
	PresentPage          func(context.Context, *mongo.Database, []api.Chat) (map[string]PageDetails, error)
	Moderate             func(context.Context, *mongo.Database, *api.Chat, bson.M) (bool, error)
	SystemText           map[string]string
	ArchivedNotice       func(string) string
	Channels             map[string]string
	MemberPage           func(context.Context, *mongo.Database, *api.Chat, bson.M, string, int64, int64) (*MemberPage, error)
	RefreshContactCounts func(context.Context, *mongo.Database, string, string) error
	SavedContacts        func(context.Context, *mongo.Database, string, []string) (bool, error)
	Counters             func(bson.M) bson.M
	Restrict             func(context.Context, *mongo.Database, *api.Chat, bson.M) (bool, error)
}

type Chats struct {
	Notifications notifications.Routing
	Sessions      *SessionRegistry
	Firebase      bool
	Demo          bool
	Redis         redis.Client
	Directory
	Presentation
	Profile bson.M
}

func (c Chats) menu(u bson.M) bson.M {
	if c.Counters != nil {
		return c.Counters(u)
	}
	return accounts.MenuCounters(u)
}

func (c Chats) Profiles(ctx context.Context, ids []string) (map[string]bson.M, error) {
	out := map[string]bson.M{}
	ids = util.DistinctIDs(ids)
	if len(ids) == 0 {
		return out, nil
	}
	rows, err := store.Find[bson.M](ctx, c.DB.Collection("users"), bson.M{"userId": bson.M{"$in": ids}}, options.Find().SetProjection(bson.M{
		"userId": 1, "name": 1, "initials": 1, "gender": 1, "images": 1, "status": 1, "profileStatus": 1, "deletedAtIso": 1, "workspaceGroupId": 1, "blockedUserIds": 1,
	}))
	for _, row := range rows {
		out[mapper.Text(row, "userId")] = row
	}
	return out, err
}

func (c Chats) actor(ctx context.Context, id string) (bson.M, error) {
	parent := mapper.Text(c.Profile, "accountUserId")
	if parent != "" {
		// Resolve the account for a private room even when it is now read-only.
		copy, err := store.One[api.Chat](c.DB.Collection(api.ChatCollection).FindOne(ctx, bson.M{"ownerUserId": parent, "id": id, "channelType": "contact"}))
		if err != nil {
			return nil, err
		}
		if copy != nil && copy.ChannelType == "contact" {
			u, err := store.One[bson.M](c.DB.Collection("users").FindOne(ctx, bson.M{"userId": parent}))
			if u == nil || err != nil {
				return nil, err
			}
			return *u, nil
		}
	}
	return c.Profile, nil
}

func IsAdmin(u bson.M) bool {
	id := mapper.Text(u, "userId")
	return strings.EqualFold(mapper.Text(u, "hostTier"), "admin") || strings.EqualFold(mapper.Text(u, "statusText"), "admin workspace") || id == "admin-demo-ava" || id == "admin-demo-noel"
}

func (c Chats) access(ctx context.Context, chat *api.Chat, u bson.M) (bool, error) {
	id := mapper.Text(u, "userId")
	if id == "" {
		return false, nil
	}
	if c.Restrict != nil {
		if ok, err := c.Restrict(ctx, c.DB, chat, u); err != nil || !ok {
			return false, err
		}
	}
	if strings.TrimSpace(chat.OwnerUserID) == id {
		return true, nil
	}
	if mapper.Support(chat) && IsAdmin(u) {
		return mapper.Text(u, "workspaceGroupId") == chat.SupportBaseGroupID, nil
	}
	return slices.ContainsFunc(chat.MemberIDs, func(v string) bool { return strings.TrimSpace(v) == id }), nil
}

type Snapshot struct {
	Actor   bson.M
	Records []api.Chat
	Viewer  *api.Chat
	peers   map[string]bson.M
}

// Read both profiles for an existing direct room, including requests from an
// already-open session. Group membership is independent of personal blocks.
func (c Chats) directPeers(ctx context.Context, row *api.Chat) (map[string]bson.M, int) {
	if row.ChannelType != "contact" || row.ContactGroup || len(row.MemberIDs) != 2 {
		return nil, 200
	}
	peers, err := contactUsers(ctx, c.DB, row.MemberIDs)
	if err != nil {
		return nil, 503
	}
	if accounts.PersonalBlockBetween(peers[row.MemberIDs[0]], peers[row.MemberIDs[1]]) {
		return nil, 404
	}
	return peers, 200
}

func (c Chats) Require(ctx context.Context, id string) (Snapshot, int) {
	return c.require(ctx, id, false)
}

func (c Chats) require(ctx context.Context, id string, history bool) (Snapshot, int) {
	var snapshot Snapshot
	id = strings.TrimSpace(id)
	if id == "" {
		return snapshot, 404
	}
	u, err := c.actor(ctx, id)
	if err != nil {
		return snapshot, 503
	}
	actor := mapper.Text(u, "userId")
	if actor == "" {
		return snapshot, 401
	}
	records, err := c.FindByChatID(ctx, id)
	if err != nil {
		return snapshot, 503
	}
	for i := range records {
		item := &records[i]
		allowed, err := c.access(ctx, item, u)
		if err != nil {
			return Snapshot{}, 503
		}
		if !allowed {
			continue
		}
		if snapshot.Viewer == nil || item.OwnerUserID == actor {
			snapshot.Viewer = item
		}
		if item.OwnerUserID == actor {
			break
		}
	}
	if snapshot.Viewer == nil && history {
		// An archive belongs only to its owner. It must not grant live room access.
		row, err := store.One[api.Chat](c.DB.Collection(api.ChatCollection).FindOne(ctx,
			bson.M{"id": id, "ownerUserId": actor, "archivedAtIso": bson.M{"$ne": nil}}))
		if err != nil {
			return Snapshot{}, 503
		}
		if row != nil && util.ParseInstant(row.ArchivedAtISO) != nil {
			ok, err := c.access(ctx, row, u)
			if err != nil {
				return Snapshot{}, 503
			}
			if ok {
				row.MemberIDs = nil
				return Snapshot{Viewer: row, Actor: u}, 200
			}
		}
	}
	if snapshot.Viewer == nil {
		return Snapshot{}, 404
	}
	peers, status := c.directPeers(ctx, snapshot.Viewer)
	if status != 200 {
		return Snapshot{}, status
	}
	snapshot.peers = peers
	snapshot.Actor = u
	snapshot.Records = records
	return snapshot, 200
}

func (c Chats) ByID(ctx context.Context, id string) (bson.M, int) {
	snapshot, status := c.Require(ctx, id)
	if status != 200 {
		return nil, status
	}
	users := snapshot.peers
	if users == nil {
		var err error
		users, err = c.Profiles(ctx, append([]string{snapshot.Viewer.LastSenderID, snapshot.Viewer.LastSubjectUserID}, snapshot.Viewer.MemberIDs...))
		if err != nil {
			return nil, 503
		}
	}
	return mapper.Chat(snapshot.Viewer, users, snapshot.Actor, c.Counters != nil), 200
}

func (c Chats) Header(ctx context.Context, id string, known *int64) (bson.M, int) {
	id = strings.TrimSpace(id)
	if id == "" {
		return nil, 400
	}
	u, err := c.actor(ctx, id)
	if err != nil {
		return nil, 503
	}
	owner := mapper.Text(u, "userId")
	if owner == "" {
		return nil, 401
	}
	row, err := c.FindByOwnerUserIDAndChatID(ctx, owner, id)
	if err != nil {
		return nil, 503
	}
	if row == nil {
		return nil, 404
	}
	peers, status := c.directPeers(ctx, row)
	if status != 200 {
		return nil, status
	}
	if sender := row.LastSenderID; sender != "" && sender != owner && peers == nil {
		visible := accounts.VisiblePeerFilter(u)
		if slices.Contains(accounts.ProfileStrings(u["blockedUserIds"]), sender) {
			row.LastSenderID = ""
		} else {
			visible["userId"] = sender
			err := c.DB.Collection("users").FindOne(ctx, visible, options.FindOne().SetProjection(bson.M{"_id": 1})).Err()
			if errors.Is(err, mongo.ErrNoDocuments) {
				row.LastSenderID = ""
			} else if err != nil {
				return nil, 503
			}
		}
	}
	if row.LastSubjectUserID != "" {
		subjects, err := c.Profiles(ctx, []string{row.LastSubjectUserID})
		if err != nil {
			return nil, 503
		}
		row.LastMessage = mapper.NoticeText(row.LastMessage, row.LastSubjectUserID, u, subjects, row.MemberIDs)
	}
	return mapper.Header(row, known, c.menu(u)), 200
}

func OwnerKey(owner, id string) string {
	return "chat-owner-copy:" + util.NameUUID(strings.TrimSpace(owner)+"|"+strings.TrimSpace(id))
}

func (c Chats) ContactProfiles(ctx context.Context, actor string, targets []string, approved bool) (map[string]bson.M, int) {
	if len(targets) == 0 || len(targets) > 100 || slices.Contains(targets, actor) || slices.Contains(targets, "") {
		return nil, 400
	}
	if !approved && c.SavedContacts == nil {
		return nil, 403
	}
	if !approved {
		found, err := c.SavedContacts(ctx, c.DB, actor, targets)
		if err != nil {
			return nil, 503
		}
		if !found {
			return nil, 404
		}
	}
	ids := append([]string{actor}, targets...)
	users, err := contactUsers(ctx, c.DB, ids)
	if err != nil {
		return nil, 503
	}
	for _, id := range ids {
		u := users[id]
		if !availablePeer(users[actor], u) {
			return nil, 404
		}
	}
	return users, 200
}

func (c Chats) Contact(ctx context.Context, target string) (bson.M, int) {
	actor := cmp.Or(mapper.Text(c.Profile, "accountUserId"), mapper.Text(c.Profile, "userId"))
	target = strings.TrimSpace(target)
	if actor == "" {
		return nil, 401
	}
	if target == "" || actor == target {
		return nil, 400
	}
	permission, err := (Permissions{DB: c.DB}).ByID(ctx, PairID(actor, target))
	if err != nil {
		return nil, 503
	}
	approved := permission != nil && permission.Status == "approved"
	users, status := c.ContactProfiles(ctx, actor, []string{target}, approved)
	if status != 200 {
		return nil, status
	}
	if !approved {
		return nil, 403
	}
	id, err := c.ensureDirectChat(ctx, actor, target, users, permission.Version)
	if err != nil {
		return nil, 503
	}
	return c.ByID(ctx, id)
}

func (d Directory) directChat(ctx context.Context, actor, target string) (*api.Chat, error) {
	ids := []string{actor, target}
	// A shared room needs an active copy for both owners, with just this pair.
	rows, err := store.Find[api.Chat](ctx, d.DB.Collection(api.ChatCollection), bson.M{
		"channelType": "contact", "contactGroup": bson.M{"$ne": true}, "ownerUserId": bson.M{"$in": ids}, "archivedAtIso": nil,
		"memberIds": bson.M{"$all": ids, "$size": 2},
	})
	if err != nil {
		return nil, err
	}
	for i := range rows {
		if rows[i].OwnerUserID == actor && slices.ContainsFunc(rows, func(peer api.Chat) bool {
			return peer.OwnerUserID == target && peer.ChatID == rows[i].ChatID
		}) {
			return &rows[i], nil
		}
	}
	return nil, nil
}

func (d Directory) ensureDirectChat(ctx context.Context, actor, target string, users map[string]bson.M, version *int64) (string, error) {
	current, err := d.directChat(ctx, actor, target)
	if err != nil {
		return "", err
	}
	if current != nil {
		return current.ChatID, nil
	}
	left, right := orderedPair(actor, target)
	ids := []string{left, right}
	chats := d.DB.Collection(api.ChatCollection)
	id := requestRoomID(left, right, version, false)
	now := util.ISO(time.Now())
	for i, owner := range ids {
		peer := ids[1-i]
		other := users[peer]
		name := mapper.Text(other, "name")
		avatar := cmp.Or(mapper.Text(other, "initials"), mapper.MessageInitials(cmp.Or(name, peer)))
		fields := bson.M{"id": id, "ownerUserId": owner, "channelType": "contact", "memberIds": ids, "title": name, "avatar": avatar, "lastMessage": "", "lastSenderId": "", "unread": 0, "revision": int64(1), "dateIso": now}
		// Reopening never overwrites messages or the owner's unread counter.
		_, err = chats.UpdateOne(ctx, bson.M{"_id": OwnerKey(owner, id)}, bson.M{"$setOnInsert": fields}, options.UpdateOne().SetUpsert(true))
		if err != nil {
			return "", err
		}
	}
	return id, nil
}

// Reserve the approval version on request so retries and acceptance share one history.
func requestRoomID(left, right string, version *int64, pending bool) string {
	id := "c-contact-" + base64.RawURLEncoding.EncodeToString([]byte(left+"\n"+right))
	if version == nil {
		return id
	}
	v := *version
	if pending {
		v++
	}
	return id + "." + strconv.FormatInt(v, 10)
}

func (d Directory) applyChatInvitation(ctx context.Context, change api.Change, users map[string]bson.M) error {
	id, creator := change.GroupChatID, change.RequestedBy
	pending := change.Status == "pending"
	group := id != ""
	if !group {
		id = requestRoomID(change.LeftUserID, change.RightUserID, change.Version, pending)
	}
	peer := change.LeftUserID
	if peer == creator {
		peer = change.RightUserID
	}
	title := users[peer]
	if group {
		title = users[creator]
	}
	rows := d.DB.Collection(api.ChatCollection)
	fields := bson.M{
		"id": id, "channelType": "contact", "contactGroup": group, "ownerUserId": creator,
		"title": mapper.Text(title, "name"), "avatar": mapper.Text(title, "initials"),
		"dateIso": change.RequestedAtISO,
		"unread":  0, "revision": int64(1), "lastMessage": "", "lastSenderId": "",
	}
	key := bson.M{"_id": OwnerKey(creator, id)}
	if change.Status == "rejected" {
		return d.removePendingMember(ctx, id, peer)
	}
	if pending {
		// Only the requester has a chat row until a recipient accepts.
		fields["createdBy"], fields["createdAtIso"] = creator, change.RequestedAtISO
		if group {
			fields["groupCreatedBy"], fields["groupCreatedAtIso"] = creator, change.RequestedAtISO
		}
		fields["memberIds"] = []string{creator}
		if change.Message != "" {
			at := util.ParseInstant(change.RequestedAtISO)
			if at == nil {
				return errors.New("invalid request timestamp")
			}
			msg := newChatMessage(id, id+"-request", creator, "", users[creator], *at, dto.MessageRequest{Text: change.Message, Attachments: []document.ChatMessageAttachmentRecord{}})
			msg.RefreshMessageSearchFields()
			if _, err := d.DB.Collection(document.ChatMessageCollection).UpdateOne(ctx, bson.M{"_id": msg.MongoID}, bson.M{"$setOnInsert": msg}, options.UpdateOne().SetUpsert(true)); err != nil {
				return err
			}
			maps.Copy(fields, summaryFields(msg))
		}
		update := bson.M{"$setOnInsert": fields, "$addToSet": bson.M{"pendingMemberIds": peer}}
		_, err := rows.UpdateOne(ctx, key, update, options.UpdateOne().SetUpsert(true))
		if err != nil || !group {
			return err
		}
		_, err = rows.UpdateMany(ctx, bson.M{"id": id, "archivedAtIso": nil, "ownerUserId": bson.M{"$ne": creator}}, bson.M{"$addToSet": bson.M{"pendingMemberIds": peer}})
		return err
	}
	// Serialize concurrent acceptances through the requester's roster.
	var room api.Chat
	update := bson.M{"$addToSet": bson.M{"memberIds": peer}, "$inc": bson.M{"revision": 1}}
	update["$pull"] = bson.M{"pendingMemberIds": peer}
	key["archivedAtIso"] = nil
	err := rows.FindOneAndUpdate(ctx, key, update,
		options.FindOneAndUpdate().SetReturnDocument(options.After)).Decode(&room)
	if err != nil {
		return err
	}
	for key, value := range map[string]string{
		"createdBy": room.CreatedBy, "createdAtIso": room.CreatedAtISO,
		"groupCreatedBy": room.GroupCreatedBy, "groupCreatedAtIso": room.GroupCreatedAtISO,
	} {
		if value != "" {
			fields[key] = value
		}
	}
	group = group || room.ContactGroup
	if group {
		fields["contactGroup"] = true
		fields["pendingMemberIds"] = append([]string{}, room.PendingMemberIDs...)
	}
	fields["ownerUserId"], fields["memberIds"] = peer, room.MemberIDs
	fields["title"], fields["avatar"] = mapper.Text(users[creator], "name"), mapper.Text(users[creator], "initials")
	fields["lastMessageId"], fields["lastMessage"], fields["lastSenderId"], fields["dateIso"] = room.LastMessageID, room.LastMessage, room.LastSenderID, room.DateISO
	fields["invitedByUserId"], fields["invitedAtIso"] = creator, change.RequestedAtISO
	peerKey := bson.M{"_id": OwnerKey(peer, id)}
	saved, err := rows.UpdateOne(ctx, peerKey, bson.M{"$setOnInsert": fields}, options.UpdateOne().SetUpsert(true))
	if err != nil {
		return err
	}
	if group {
		if saved.MatchedCount > 0 {
			// A repeated approval must not reset an active member's unread count.
			peerKey["archivedAtIso"] = bson.M{"$ne": nil}
			restore := bson.M{"memberIds": room.MemberIDs, "pendingMemberIds": fields["pendingMemberIds"],
				"lastMessageId": room.LastMessageID, "lastMessage": room.LastMessage, "lastSenderId": room.LastSenderID, "dateIso": room.DateISO,
				"invitedByUserId": creator, "invitedAtIso": change.RequestedAtISO}
			if _, err = rows.UpdateOne(ctx, peerKey, bson.M{"$set": restore, "$unset": bson.M{"archivedAtIso": ""}, "$inc": bson.M{"revision": 1}}); err != nil {
				return err
			}
		}
		if err := d.SyncContactMembers(ctx, id, room.MemberIDs); err != nil {
			return err
		}
		return d.removePendingMember(ctx, id, peer)
	}
	return nil
}

func (d Directory) removePendingMember(ctx context.Context, id, peer string) error {
	_, err := d.DB.Collection(api.ChatCollection).UpdateMany(ctx, bson.M{"id": id, "pendingMemberIds": peer, "archivedAtIso": nil}, bson.M{"$pull": bson.M{"pendingMemberIds": peer}})
	return err
}

// An invitation can be accepted between reading the roster and inserting a member's row.
// Merge the stored copies after insertion, just as when adding an existing contact.
func (d Directory) SyncContactMembers(ctx context.Context, id string, participants []string) error {
	copies, err := d.FindByChatID(ctx, id)
	if err != nil {
		return err
	}
	participants = util.DistinctIDs(append(participants, ContactParticipants(copies)...))
	filter := bson.M{"id": id, "archivedAtIso": nil, "memberIds": bson.M{"$not": bson.M{"$all": participants}}}
	_, err = d.DB.Collection(api.ChatCollection).UpdateMany(ctx, filter,
		bson.M{"$set": bson.M{"contactGroup": true}, "$addToSet": bson.M{"memberIds": bson.M{"$each": participants}}, "$inc": bson.M{"revision": 1}})
	return err
}

func ContactParticipants(copies []api.Chat) []string {
	var ids []string
	for _, copy := range copies {
		ids = append(ids, copy.MemberIDs...)
	}
	return util.DistinctIDs(ids)
}
