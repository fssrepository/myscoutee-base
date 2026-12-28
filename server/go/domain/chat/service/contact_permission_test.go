package service

import (
	"errors"
	"math"
	"testing"

	"github.com/fssrepository/myscoutee-base/server/go/domain/chat/api"
	"github.com/fssrepository/myscoutee-base/server/go/domain/chat/document"
	mt "github.com/fssrepository/myscoutee-base/server/go/internal/mongotest"
	"go.mongodb.org/mongo-driver/v2/bson"
)

// Same persisted keys as ContactPermissionsTest in the Java reference.
func TestPairIDMatchesJavaCodeUnitOrderAndLength(t *testing.T) {
	for _, tc := range []struct{ a, b, key string }{
		{"sender", "viewer", "6:senderviewer"},
		{"a", "bc", "1:abc"}, {"ab", "c", "2:abc"},
		{"Éva", "Őrs", "3:ÉvaŐrs"},
		{"😀", "\ue000", "2:😀\ue000"},
		{"a😀", "b", "3:a😀b"},
	} {
		if PairID(tc.a, tc.b) != tc.key || PairID(tc.b, tc.a) != tc.key {
			t.Fatalf("%q and %q require %q", tc.a, tc.b, tc.key)
		}
	}
}
func TestContactPermissionsRetryAndOptimisticVersioning(t *testing.T) {
	change := api.Change{ID: PairID("a", "b"), LeftUserID: "a", RightUserID: "b", RequestedBy: "a", Status: "requested"}
	f := mt.New(t, mt.Written(1), mt.Written(1))
	p := Permissions{DB: f.DB}
	first, err := p.Save(t.Context(), change)
	if err != nil || first == nil || *first.Version != 0 {
		t.Fatal(first, err)
	}
	change.Status = "approved"
	change.Version = first.Version
	approved, err := p.Save(t.Context(), change)
	if err != nil || approved == nil || *approved.Version != 1 || f.Commands[1].Lookup("updates", "0", "q", "version").AsInt64() != 0 {
		t.Fatal(approved, err)
	}
	f = mt.New(t, mt.Written(0), mt.Rows("contactChatAccess", approved), mt.Written(0), mt.Rows("contactChatAccess", first))
	p.DB = f.DB
	if got, err := p.Save(t.Context(), change); err != nil || got.Status != "approved" {
		t.Fatal(got, err)
	}
	if got, err := p.Save(t.Context(), change); !errors.Is(err, ErrConflict) || got != nil {
		t.Fatal(got, err)
	}
	change.Version = new(int64(math.MaxInt64))
	if _, err := p.Save(t.Context(), change); !errors.Is(err, ErrConflict) {
		t.Fatal(err)
	}
}
func TestContactReopenMatchesJavaWorkspaceAndUnreadRules(t *testing.T) {
	const id = "c-contact-c2VuZGVyCnZpZXdlcg"
	approved := mt.Rows(document.ContactChatAccessCollection, bson.M{"status": "approved"})
	profiles := mt.Rows("users", bson.M{"userId": "viewer"}, bson.M{"userId": "sender"})
	for _, tc := range []struct {
		name    string
		status  int
		replies []bson.D
	}{
		{"no permission", 403, []bson.D{mt.Rows(document.ContactChatAccessCollection)}},
		{"different workspace", 404, []bson.D{approved, mt.Rows("users", bson.M{"userId": "viewer"}, bson.M{"userId": "sender", "workspaceGroupId": "different"})}},
		{"blocked by viewer", 404, []bson.D{approved, mt.Rows("users", bson.M{"userId": "viewer", "blockedUserIds": bson.A{"sender"}}, bson.M{"userId": "sender"})}},
		{"blocked by sender", 404, []bson.D{approved, mt.Rows("users", bson.M{"userId": "viewer"}, bson.M{"userId": "sender", "blockedUserIds": bson.A{"viewer"}})}},
		{"reopen", 200, []bson.D{approved, profiles,
			mt.Rows(api.ChatCollection, api.Chat{OwnerUserID: "viewer", ChatID: id}, api.Chat{OwnerUserID: "sender", ChatID: id}),
			mt.Rows(api.ChatCollection, api.Chat{OwnerUserID: "viewer", ChatID: id, ChannelType: "contact", Unread: new(int32(7)), MemberIDs: []string{"viewer", "sender"}}), profiles}},
	} {
		t.Run(tc.name, func(t *testing.T) {
			c, cmd := chatFixture(t, tc.replies...)
			c.Profile = bson.M{"userId": "viewer"}
			result, status := c.Contact(t.Context(), "sender")
			if status != tc.status || len(*cmd) != len(tc.replies) {
				t.Fatal(result, status, len(*cmd))
			}
			if status == 200 {
				if result["id"] != id || result["unread"] != int32(7) {
					t.Fatal(result)
				}
			}
		})
	}
}

func TestPersonalBlockRevokesExistingDirectRoomAccessOnly(t *testing.T) {
	room := api.Chat{OwnerUserID: "me", ChatID: "room", ChannelType: "contact", MemberIDs: []string{"me", "other"}}
	profiles := mt.Rows("users", bson.M{"userId": "me"}, bson.M{"userId": "other", "blockedUserIds": bson.A{"me"}})
	rows := mt.Rows(api.ChatCollection, room)
	c, commands := chatFixture(t, rows, profiles, rows, profiles)
	if _, status := c.Require(t.Context(), "room"); status != 404 {
		t.Fatal(status)
	}
	if _, status := c.Header(t.Context(), "room", nil); status != 404 {
		t.Fatal(status)
	}
	if len(*commands) != 4 {
		t.Fatalf("commands %d", len(*commands))
	}
	room.ContactGroup = true
	c, commands = chatFixture(t, mt.Rows(api.ChatCollection, room))
	if _, status := c.Require(t.Context(), "room"); status != 200 || len(*commands) != 1 {
		t.Fatal(status)
	}
}
