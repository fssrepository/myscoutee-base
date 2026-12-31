package service

import (
	"context"
	"testing"

	"github.com/fssrepository/myscoutee-base/server/go/domain/chat/api"
	"github.com/fssrepository/myscoutee-base/server/go/domain/chat/document"
	"github.com/fssrepository/myscoutee-base/server/go/domain/chat/dto"

	mt "github.com/fssrepository/myscoutee-base/server/go/internal/mongotest"
	"go.mongodb.org/mongo-driver/v2/bson"
	"go.mongodb.org/mongo-driver/v2/mongo"
)

func TestPersonalBlockArchivesOnlyDirectRoomOfBlocker(t *testing.T) {
	pair := PairID("a", "b")
	direct := bson.M{"_id": pair, "leftUserId": "a", "rightUserId": "b", "requestedBy": "a", "status": "approved", "version": int64(1)}
	group := bson.M{"_id": "group:" + pair, "leftUserId": "a", "rightUserId": "b", "groupChatId": "group", "requestedBy": "a", "status": "approved", "version": int64(1)}
	db := mt.New(t, mt.Rows("users", bson.M{"userId": "a"}, bson.M{"userId": "b"}), mt.Written(1),
		mt.Rows(document.ChatAccessCollection, direct, group), mt.Rows(api.ChatCollection, bson.M{"_id": "b:direct", "id": "direct", "ownerUserId": "b"}), mt.Written(1), mt.Value(bson.M{"id": "direct", "ownerUserId": "b"}), mt.Written(1), mt.Written(0), mt.Written(0))
	sessions := &SessionRegistry{rooms: map[roomKey]map[string]*Session{}, calls: map[roomKey]*callRoom{}}
	cancelled, cancel := context.WithCancel(t.Context())
	defer cancel()
	left := sessions.Register(false, "direct", "b", cancel)
	unexpected := func() { t.Error("disconnected another user, room or database") }
	remainingSession := sessions.Register(false, "direct", "a", unexpected)
	sessions.Register(true, "direct", "b", unexpected)
	sessions.Register(false, "group", "b", unexpected)
	sessions.calls[left.room] = &callRoom{id: "call", participants: []participant{{SessionID: left.ID, UserID: left.User}, {SessionID: remainingSession.ID, UserID: remainingSession.User}}}
	chats := Chats{Directory: Directory{DB: db.DB}, Sessions: sessions}
	status := chats.ChangeChatAccess(t.Context(), "b", "a", dto.ContactChatAccessCommand{Action: "block"})
	if cancelled.Err() == nil {
		t.Fatal("the blocker's private socket stayed open")
	}
	sessions.Unregister(left)
	if len(callEvent(t, remainingSession, "roster")["participants"].([]any)) != 1 {
		t.Fatal("unexpected call participants")
	}
	if status != 200 || len(db.Commands) != 9 {
		t.Fatalf("%d: %v", status, db.Commands)
	}
	write := db.Commands[1].Lookup("updates").Array().Index(0).Document()
	if write.Lookup("q", "userId").StringValue() != "b" || write.Lookup("u", "$addToSet", "blockedUserIds").StringValue() != "a" {
		t.Fatal(write)
	}
	remaining := db.Commands[4].Lookup("updates").Array().Index(0).Document()
	if remaining.Lookup("q", "ownerUserId").StringValue() != "a" || remaining.Lookup("u", "$pull", "memberIds").StringValue() != "b" ||
		remaining.Lookup("u", "$set", "archivedAtIso").Type != 0 || remaining.Lookup("u", "$set", "avatar").StringValue() != "" ||
		remaining.Lookup("u", "$set", "title").StringValue() != "" || remaining.Lookup("u", "$set", "unread").Type != 0 {
		t.Fatal(remaining)
	}
	archive := db.Commands[5]
	if archive.Lookup("query", "ownerUserId").StringValue() != "b" || archive.Lookup("query", "archivedAtIso").Type != bson.TypeNull ||
		archive.Lookup("update", "$set", "archivedAtIso").Type == 0 || !db.Commands[3].Lookup("filter", "contactGroup", "$ne").Boolean() {
		t.Fatal(archive)
	}
	change := db.Commands[6].Lookup("updates").Array().Index(0).Document()
	if change.Lookup("u", "status").StringValue() != "archived" || change.Lookup("u", "version").Int64() != 2 {
		t.Fatal(change)
	}
}

func TestPersonalBlockUnblockPreservesReverseBlockAndHistory(t *testing.T) {
	profiles := mt.Rows("users", bson.M{"userId": "a", "blockedUserIds": bson.A{"b"}}, bson.M{"userId": "b", "blockedUserIds": bson.A{"a"}})
	db := mt.New(t, profiles, mt.Rows(document.ChatAccessCollection), mt.Written(1), mt.Written(0), mt.Written(0))
	var refreshed bool
	chats := Chats{Directory: Directory{DB: db.DB}}
	chats.RefreshContactCounts = func(_ context.Context, _ *mongo.Database, actor, peer string) error {
		refreshed = actor == "a" && peer == "b"
		return nil
	}
	status := chats.ChangeChatAccess(t.Context(), "a", "b", dto.ContactChatAccessCommand{Action: "unblock"})
	if !refreshed {
		t.Fatal("missing contact count refresh")
	}
	if status != 200 || len(db.Commands) != 5 {
		t.Fatalf("%d: %v", status, db.Commands)
	}
	if db.Commands[3].Lookup("updates", "0", "u", "$set", "hiddenByBlock").Boolean() != true {
		t.Fatal("reverse block exposed notifications")
	}
	write := db.Commands[2].Lookup("updates").Array().Index(0).Document()
	if write.Lookup("q", "userId").StringValue() != "a" || write.Lookup("u", "$pull", "blockedUserIds").StringValue() != "b" {
		t.Fatal(write)
	}
}

func TestPersonalBlockCancelsPendingGroupInviteWithoutClosingTheGroup(t *testing.T) {
	pending := bson.M{"_id": "group:" + PairID("a", "b"), "leftUserId": "a", "rightUserId": "b", "groupChatId": "group", "requestedBy": "a", "status": "pending", "version": int64(0)}
	db := mt.New(t, mt.Rows("users", bson.M{"userId": "a"}, bson.M{"userId": "b"}), mt.Written(1), mt.Rows(document.ChatAccessCollection, pending), mt.Written(1), mt.Written(1), mt.Written(1), mt.Written(0), mt.Written(0))
	status := (Chats{Directory: Directory{DB: db.DB}}).ChangeChatAccess(t.Context(), "b", "a", dto.ContactChatAccessCommand{Action: "block"})
	if status != 200 || len(db.Commands) != 8 || db.Commands[3].Lookup("updates").Array().Index(0).Document().Lookup("u", "$pull", "pendingMemberIds").StringValue() != "b" || db.Commands[4].Lookup("update").StringValue() != "users" || db.Commands[5].Lookup("update").StringValue() != document.ChatAccessCollection {
		t.Fatalf("%d: %v", status, db.Commands)
	}
}

func TestPersonalBlockPageOnlyReturnsOwnerCardFields(t *testing.T) {
	owner := bson.M{"userId": "a", "blockedUserIds": bson.A{"b", "c", "d"}}
	db := mt.New(t, mt.Rows("users", bson.M{"userId": "c", "name": "C", "images": bson.A{"picture", "private"}, "email": "secret", "blockedUserIds": bson.A{"b"}}))
	result, err := BlockedPage(t.Context(), db.DB, owner, PageQuery{Cursor: "1", Limit: 1})
	if err != nil || result["nextCursor"] != "2" || result["total"] != int64(3) || len(db.Commands) != 1 {
		t.Fatalf("%v %v", result, err)
	}
	ids, _ := db.Commands[0].Lookup("filter", "userId", "$in").Array().Values()
	card := result["items"].([]bson.M)[0]
	if len(ids) != 1 || ids[0].StringValue() != "c" || card["id"] != "c" || card["avatarUrl"] != "picture" || len(card) != 5 {
		t.Fatal(ids, card)
	}
	other, err := BlockedPage(t.Context(), db.DB, bson.M{"userId": "b"}, PageQuery{})
	if err != nil || other["total"] != int64(0) || len(db.Commands) != 1 {
		t.Fatal(other, err)
	}
}

func TestPersonalBlockKeepsRemainingMemberHistoryReadable(t *testing.T) {
	room := ownedChat()
	room.MemberIDs = []string{"me"}
	count := func(n int) bson.D { return chatRows("counts", bson.M{"n": n}) }
	c, commands := messageChat(t, chatRows(api.ChatCollection, room), count(1),
		chatRows("messages", messageRow("peer")), chatRows("users", bson.M{
			"userId": "peer", "blockedUserIds": bson.A{"me"}, "images": bson.A{"photo"},
		}), count(0))
	result, status := c.Messages(t.Context(), "chat", "", "", 10, false)
	if status != 200 || len(*commands) != 5 {
		t.Fatal(status, *commands)
	}
	item := result["items"].([]bson.M)[0]
	if item["text"] != "original" || item["senderName"] != "" || item["senderImageUrl"] != "" || item["senderId"] != "" {
		t.Fatal(item)
	}
	c, _ = messageChat(t, chatRows(api.ChatCollection, room))
	c.Profile = bson.M{"userId": "peer"}
	if _, status := c.Require(t.Context(), "chat"); status != 404 {
		t.Fatal("departed member still has active room access", status)
	}
}

func TestArchiveMemberDebitsOnlyTheFirstTransition(t *testing.T) {
	room := ownedChat()
	c, commands := messageChat(t, mt.Value(room), mt.Written(1), mt.Value(nil))
	for range 2 {
		if err := c.ArchiveMember(t.Context(), &room, "2026-12-01T10:00:00Z"); err != nil {
			t.Fatal(err)
		}
	}
	if len(*commands) != 3 {
		t.Fatal(*commands)
	}
	write := (*commands)[0]
	if write.Lookup("query", "archivedAtIso").Type != bson.TypeNull || write.Lookup("update", "$set", "unread").AsInt64() != 0 || write.Lookup("update", "$set", "lastMessage").Type != 0 {
		t.Fatal(write)
	}
	increment := (*commands)[1].Lookup("updates", "0", "u", "$inc").Document()
	if increment.Lookup("activities.chats").AsInt64() != -4 || increment.Lookup("activities.chat.all").AsInt64() != -4 {
		t.Fatal(increment)
	}
}

func TestPersonalBlockDuplicatesAndUnblockFailure(t *testing.T) {
	ctx := t.Context()
	owner, peer := bson.M{"userId": "a"}, bson.M{"userId": "b"}
	c, cmd := chatFixture(t, mt.Written(0), mt.Rows("access"), mt.Rows("access"), mt.Failure(), mt.Rows("users"))
	if c.setPersonalBlock(ctx, owner, nil, "b", false) != 200 || c.setPersonalBlock(ctx, owner, nil, "b", true) != 404 || c.setPersonalBlock(ctx, owner, bson.M{"workspaceGroupId": "g"}, "b", true) != 404 || len(*cmd) != 0 {
		t.Fatal("unexpected write")
	}
	if got := c.setPersonalBlock(ctx, owner, peer, "b", true); got != 503 {
		t.Fatal(got)
	}
	owner["blockedUserIds"] = bson.A{"b"}
	if status := c.setPersonalBlock(ctx, owner, peer, "b", true); status != 200 || len(*cmd) != 2 {
		t.Fatal(status)
	}
	if status := c.setPersonalBlock(ctx, owner, peer, "b", false); status != 503 {
		t.Fatal(status)
	}
	page, err := BlockedPage(ctx, c.DB, owner, PageQuery{})
	if err != nil {
		t.Fatal(err)
	}
	if card := page["items"].([]bson.M)[0]; len(card) != 1 || card["id"] != "b" {
		t.Fatal(card)
	}
}

func TestPendingGroupLeaveAndMissingVersion(t *testing.T) {
	ctx := t.Context()
	pending := document.ContactChatAccess{ID: "pair", LeftUserID: "a", RightUserID: "b", RequestedBy: "a", GroupChatID: "group", Status: "pending"}
	c, cmd := chatFixture(t, mt.Rows("access", pending), mt.Written(1), mt.Written(1), mt.Written(1), mt.Failure())
	if err := c.retireRoomAccess(ctx, &api.Chat{ChatID: "group", OwnerUserID: "a", PendingMemberIDs: []string{"b"}, ContactGroup: true}, "now"); err != nil {
		t.Fatal(err)
	}
	if len(*cmd) != 4 || (*cmd)[3].Lookup("documents", "0", "version").AsInt64() != 0 {
		t.Fatal("initial version")
	}
	pending.RequestedBy = "b"
	if err := c.retireAccess(ctx, pending, "a", "b", "now"); err == nil || (*cmd)[4].Lookup("updates", "0", "u", "$pull", "pendingMemberIds").StringValue() != "a" {
		t.Fatal(err)
	}
}
