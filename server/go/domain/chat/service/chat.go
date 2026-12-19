package service

import (
	"cmp"
	"context"
	"encoding/base64"
	"slices"
	"strings"
	"time"
	"unicode/utf16"

	"go.mongodb.org/mongo-driver/v2/bson"
	"go.mongodb.org/mongo-driver/v2/mongo"
	"go.mongodb.org/mongo-driver/v2/mongo/options"

	store "github.com/fssrepository/myscoutee-base/server/go/common/mongo"
	"github.com/fssrepository/myscoutee-base/server/go/common/redis"
	"github.com/fssrepository/myscoutee-base/server/go/common/util"
	accounts "github.com/fssrepository/myscoutee-base/server/go/domain/accounts/service"
	"github.com/fssrepository/myscoutee-base/server/go/domain/chat/api"
	"github.com/fssrepository/myscoutee-base/server/go/domain/chat/mapper"
	notifications "github.com/fssrepository/myscoutee-base/server/go/domain/notifications/service"
)

type PageDetails struct {
	Metrics           bson.M
	NavigationContext bson.M
}

type Presentation struct {
	PresentPage   func(context.Context, *mongo.Database, []api.Chat) (map[string]PageDetails, error)
	Moderate      func(context.Context, *mongo.Database, *api.Chat, bson.M) (bool, error)
	SystemText    map[string]string
	Channels      map[string]string
	MemberPage    func(context.Context, *mongo.Database, *api.Chat, string, int64, int64) (*MemberPage, error)
	SavedContacts func(context.Context, *mongo.Database, string, []string) (bool, error)
	Counters      func(bson.M) bson.M
	Restrict      func(context.Context, *mongo.Database, *api.Chat, bson.M) (bool, error)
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
		"userId": 1, "name": 1, "initials": 1, "gender": 1, "images": 1, "status": 1, "profileStatus": 1, "deletedAtIso": 1, "workspaceGroupId": 1,
	}))
	for _, row := range rows {
		out[mapper.Text(row, "userId")] = row
	}
	return out, err
}

func (c Chats) actor(ctx context.Context, id string) (bson.M, error) {
	parent := mapper.Text(c.Profile, "accountUserId")
	if parent != "" {
		copy, err := c.FindByOwnerUserIDAndChatID(ctx, parent, id)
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
}

func (c Chats) Require(ctx context.Context, id string) (Snapshot, int) {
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
	if snapshot.Viewer == nil {
		return Snapshot{}, 404
	}
	snapshot.Actor = u
	snapshot.Records = records
	return snapshot, 200
}

func (c Chats) ByID(ctx context.Context, id string) (bson.M, int) {
	snapshot, status := c.Require(ctx, id)
	if status != 200 {
		return nil, status
	}
	users, err := c.Profiles(ctx, snapshot.Viewer.MemberIDs)
	if err != nil {
		return nil, 503
	}
	return mapper.Chat(snapshot.Viewer, users, c.Counters != nil), 200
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
	users, err := c.Profiles(ctx, ids)
	if err != nil {
		return nil, 503
	}
	for _, id := range ids {
		u := users[id]
		if u == nil || mapper.Text(u, "deletedAtIso") != "" || strings.EqualFold(mapper.Text(u, "profileStatus"), "deleted") || mapper.Text(u, "workspaceGroupId") != mapper.Text(users[actor], "workspaceGroupId") {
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
	approved, err := (Permissions{DB: c.DB}).Approved(ctx, actor, target)
	if err != nil {
		return nil, 503
	}
	ids := []string{actor, target}
	users, status := c.ContactProfiles(ctx, actor, []string{target}, approved)
	if status != 200 {
		return nil, status
	}
	if !approved {
		return nil, 403
	}
	if slices.Compare(utf16.Encode([]rune(actor)), utf16.Encode([]rune(target))) > 0 {
		slices.Reverse(ids)
	}
	id := "c-contact-" + base64.RawURLEncoding.EncodeToString([]byte(strings.Join(ids, "\n")))
	for i, owner := range ids {
		peer := ids[1-i]
		other := users[peer]
		name := mapper.Text(other, "name")
		avatar := cmp.Or(mapper.Text(other, "initials"), mapper.MessageInitials(cmp.Or(name, peer)))
		fields := bson.M{"id": id, "ownerUserId": owner, "channelType": "contact", "memberIds": ids, "title": name, "avatar": avatar, "lastMessage": "", "lastSenderId": "", "unread": 0, "revision": int64(1), "dateIso": util.ISO(time.Now())}
		// Reopening never overwrites messages or the owner's unread counter.
		_, err = c.DB.Collection(api.ChatCollection).UpdateOne(ctx, bson.M{"_id": OwnerKey(owner, id)}, bson.M{"$setOnInsert": fields}, options.UpdateOne().SetUpsert(true))
		if err != nil {
			return nil, 503
		}
	}
	return c.ByID(ctx, id)
}
