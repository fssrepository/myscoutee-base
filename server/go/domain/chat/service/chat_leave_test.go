package service

import (
	"testing"

	mt "github.com/fssrepository/myscoutee-base/server/go/internal/mongotest"
	"go.mongodb.org/mongo-driver/v2/bson"
)

func TestLeaveChatOnlyChangesTheAuthenticatedMember(t *testing.T) {
	room := bson.M{"_id": "a:room", "id": "room", "ownerUserId": "a", "memberIds": bson.A{"a", "b"}, "channelType": "contact"}
	user := mt.Rows("users", bson.M{"userId": "a", "activities": bson.M{"chats": 0}})
	db := mt.New(t, mt.Rows("chats", room), mt.Rows("chatAccess"), mt.Written(1), mt.Value(room), user)
	c := Chats{Directory: Directory{DB: db.DB}, Profile: bson.M{"userId": "a"}}
	if _, code := c.LeaveChat(t.Context(), "room"); code != 200 {
		t.Fatalf("%d: %v", code, db.Commands)
	}
	filter := db.Commands[0].Lookup("filter").Document()
	if filter.Lookup("ownerUserId").StringValue() != "a" || filter.Lookup("channelType").StringValue() != "contact" {
		t.Fatal(filter)
	}
	update := db.Commands[2].Lookup("updates", "0").Document()
	if update.Lookup("q", "id").StringValue() != "room" || update.Lookup("u", "$pull", "memberIds").StringValue() != "a" {
		t.Fatal(update)
	}
	room["archivedAtIso"] = "2026-03-09"
	retry := mt.New(t, mt.Rows("chats", room), user)
	c.DB = retry.DB
	if _, code := c.LeaveChat(t.Context(), "room"); code != 200 || len(retry.Commands) != 2 {
		t.Fatalf("repeated departure: %d %v", code, retry.Commands)
	}
}

func TestLeaveChatStopsBeforeReturningStaleCounters(t *testing.T) {
	if _, code := (Chats{}).LeaveChat(t.Context(), "room"); code != 401 {
		t.Fatal(code)
	}
	room := bson.M{"id": "room", "ownerUserId": "me", "memberIds": bson.A{"me", "peer"}}
	for _, row := range []bson.D{mt.Rows("chats"), mt.Rows("chats", bson.M{"memberIds": bson.A{"other"}})} {
		c, cmd := chatFixture(t, row)
		if _, code := c.LeaveChat(t.Context(), "room"); code != 404 || len(*cmd) != 1 {
			t.Fatal(code, *cmd)
		}
	}
	steps := []bson.D{mt.Rows("chats", room), mt.Rows("chatAccess"), mt.Written(1), mt.Value(room), mt.Rows("users", bson.M{})}
	for i := range steps {
		c, cmd := chatFixture(t, append(steps[:i:i], mt.Failure())...)
		if result, code := c.LeaveChat(t.Context(), "room"); code != 503 || result != nil || len(*cmd) != i+1 {
			t.Fatal(i, code, *cmd)
		}
	}
}

func TestLeaveGroupRetiresOnlyRelatedPermissions(t *testing.T) {
	room := bson.M{"id": "room", "ownerUserId": "me", "contactGroup": true, "memberIds": bson.A{"me", "peer"}, "pendingMemberIds": bson.A{"other"}}
	records := mt.Rows("chatAccess",
		bson.M{"_id": "direct", "leftUserId": "me", "rightUserId": "peer", "status": "approved"},
		bson.M{"_id": "incoming", "groupChatId": "room", "requestedBy": "other", "status": "pending"},
		bson.M{"_id": "current", "groupChatId": "room", "leftUserId": "peer", "rightUserId": "me", "status": "approved", "version": 1})
	for _, fail := range []bool{false, true} {
		save, want := mt.Written(1), 200
		if fail {
			save, want = mt.Failure(), 503
		}
		c, cmd := chatFixture(t, mt.Rows("chats", room), records, save, mt.Written(1), mt.Value(room), mt.Rows("users", bson.M{}))
		c.Profile = bson.M{"userId": "profile", "accountUserId": "me"}
		if _, code := c.LeaveChat(t.Context(), "room"); code != want {
			t.Fatal(code, *cmd)
		}
		change := (*cmd)[2].Lookup("updates", "0").Document()
		if change.Lookup("q", "_id").StringValue() != "current" || change.Lookup("u", "status").StringValue() != "archived" || (*cmd)[0].Lookup("filter", "ownerUserId").StringValue() != "me" {
			t.Fatal(*cmd)
		}
	}
	room["memberIds"] = bson.A{"me"}
	delete(room, "pendingMemberIds")
	c, cmd := chatFixture(t, mt.Rows("chats", room), mt.Written(0), mt.Value(room), mt.Rows("users", bson.M{}))
	if _, code := c.LeaveChat(t.Context(), "room"); code != 200 || len(*cmd) != 4 {
		t.Fatal(code, *cmd)
	}
}
