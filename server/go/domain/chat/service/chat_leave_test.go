package service

import (
	"testing"

	mt "github.com/fssrepository/myscoutee-base/server/go/internal/mongotest"
	"go.mongodb.org/mongo-driver/v2/bson"
)

func TestLeaveChatOnlyChangesTheAuthenticatedMember(t *testing.T) {
	room := bson.M{"_id": "a:room", "id": "room", "ownerUserId": "a", "memberIds": bson.A{"a", "b"}, "channelType": "contact"}
	user := mt.Rows("users", bson.M{"userId": "a", "activities": bson.M{"chats": 0}})
	db := mt.New(t, mt.Rows("chats", room), mt.Rows("contactChatAccess"), mt.Written(1), mt.Value(room), user)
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
