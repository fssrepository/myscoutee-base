package service

import (
	"context"
	"errors"
	"slices"
	"testing"

	"github.com/fssrepository/myscoutee-base/server/go/domain/chat/api"
	"github.com/fssrepository/myscoutee-base/server/go/domain/chat/document"
	mt "github.com/fssrepository/myscoutee-base/server/go/internal/mongotest"
	"go.mongodb.org/mongo-driver/v2/bson"
	"go.mongodb.org/mongo-driver/v2/mongo"
)

func TestHeaderResolvesAccountAndSender(t *testing.T) {
	parent := mt.Rows(api.ChatCollection, ownedChat())
	account := mt.Rows("users", bson.M{"userId": "me"})
	empty := mt.Rows(api.ChatCollection)
	room := ownedChat()
	room.LastSenderID = "peer"
	direct := room
	direct.MemberIDs = []string{"me", "peer"}
	notice := room
	notice.LastSenderID = "me"
	notice.LastSubjectUserID = "peer"
	notice.LastMessage = "Joined"
	rows := func(v api.Chat) bson.D { return mt.Rows(api.ChatCollection, v) }
	for _, tc := range []struct {
		name    string
		want    int
		sender  any
		replies []bson.D
	}{
		{"owner lookup failed", 503, nil, []bson.D{mt.Failure()}},
		{"account lookup failed", 503, nil, []bson.D{parent, mt.Failure()}},
		{"missing account", 401, nil, []bson.D{parent, mt.Rows("users")}},
		{"room unavailable", 503, nil, []bson.D{empty, mt.Failure()}},
		{"missing room", 404, nil, []bson.D{empty, empty}},
		{"active sender", 200, "peer", []bson.D{parent, account, rows(room), mt.Rows("users", bson.M{"_id": "peer"})}},
		{"sender disappeared", 200, nil, []bson.D{parent, account, rows(room), mt.Rows("users")}},
		{"visibility unavailable", 503, nil, []bson.D{parent, account, rows(room), mt.Failure()}},
		{"direct peers unavailable", 503, nil, []bson.D{parent, account, rows(direct), mt.Failure()}},
		{"direct peers read once", 200, "peer", []bson.D{parent, account, rows(direct), mt.Rows("users", bson.M{"userId": "me"}, bson.M{"userId": "peer"})}},
		{"notice subject unavailable", 503, nil, []bson.D{parent, account, rows(notice), mt.Failure()}},
		{"own notice", 200, "me", []bson.D{parent, account, rows(notice), mt.Rows("users", bson.M{"userId": "peer"})}},
		{"profile room", 200, nil, []bson.D{rows(api.Chat{ChannelType: "event"}), rows(ownedChat())}},
	} {
		t.Run(tc.name, func(t *testing.T) {
			c, cmd := chatFixture(t, tc.replies...)
			c.Profile = bson.M{"userId": "profile", "accountUserId": "me"}
			h, status := c.Header(t.Context(), " chat ", nil)
			if status != tc.want || len(*cmd) != len(tc.replies) || h["lastSenderId"] != tc.sender {
				t.Fatal(status, h, *cmd)
			}
			if status == 200 {
				i, owner := 2, "me"
				if tc.name == "profile room" {
					i, owner = 1, "profile"
				}
				if (*cmd)[i].Lookup("filter", "ownerUserId").StringValue() != owner || h["changed"] != true {
					t.Fatal(h, *cmd)
				}
			}
		})
	}
	if _, status := (Chats{}).Header(t.Context(), " ", nil); status != 400 {
		t.Fatal(status)
	}
}

func TestContactRoomReopenAndFailures(t *testing.T) {
	approved := mt.Rows(document.ChatAccessCollection, bson.M{"status": "approved", "version": int64(1)})
	users := mt.Rows("users", bson.M{"userId": "me", "name": "Me"}, bson.M{"userId": "peer", "name": "Peer"})
	mine := ownedChat()
	mine.MemberIDs = []string{"me", "peer"}
	other := mine
	other.OwnerUserID = "peer"
	shared := mt.Rows(api.ChatCollection, mine, other)
	stale := other
	stale.ChatID = "stale"
	split := mt.Rows(api.ChatCollection, mine, stale)
	for _, tc := range []struct {
		name    string
		status  int
		replies []bson.D
	}{
		{"permission unavailable", 503, []bson.D{mt.Failure()}},
		{"profiles unavailable", 503, []bson.D{approved, mt.Failure()}},
		{"saved but unapproved", 403, []bson.D{mt.Rows(document.ChatAccessCollection), users}},
		{"lookup failed", 503, []bson.D{approved, users, mt.Failure()}},
		{"first copy failed", 503, []bson.D{approved, users, split, mt.Failure()}},
		{"second copy failed", 503, []bson.D{approved, users, split, mt.Written(1), mt.Failure()}},
		{"both copies present", 200, []bson.D{approved, users, shared, shared, users}},
		{"two distinct rooms", 200, []bson.D{approved, users, split, mt.Written(1), mt.Written(1), shared, users}},
	} {
		t.Run(tc.name, func(t *testing.T) {
			c, cmd := chatFixture(t, tc.replies...)
			c.SavedContacts = func(context.Context, *mongo.Database, string, []string) (bool, error) { return true, nil }
			out, status := c.Contact(t.Context(), " peer ")
			if status != tc.status || len(*cmd) != len(tc.replies) || (status == 200 && out["id"] != "chat") {
				t.Fatal(status, out, *cmd)
			}
			if tc.name == "two distinct rooms" {
				for i, owner := range []string{"me", "peer"} {
					op := (*cmd)[3+i].Lookup("updates", "0").Document()
					if !op.Lookup("upsert").Boolean() || op.Lookup("u", "$set").Type != 0 || op.Lookup("u", "$setOnInsert", "ownerUserId").StringValue() != owner {
						t.Fatal(op)
					}
				}
			}
		})
	}
	c, cmd := chatFixture(t)
	for _, ids := range [][]string{nil, make([]string, 101), {"me"}, {""}} {
		if _, status := c.ContactProfiles(t.Context(), "me", ids, true); status != 400 {
			t.Fatal(ids, status)
		}
	}
	for _, err := range []error{nil, errors.New("lookup failed")} {
		c.SavedContacts = func(context.Context, *mongo.Database, string, []string) (bool, error) { return false, err }
		want := 404
		if err != nil {
			want = 503
		}
		if _, status := c.ContactProfiles(t.Context(), "me", []string{"peer"}, false); status != want {
			t.Fatal(status)
		}
	}
	if _, status := c.Contact(t.Context(), " "); status != 400 {
		t.Fatal(status)
	}
	if _, status := (Chats{}).Contact(t.Context(), "peer"); status != 401 || len(*cmd) != 0 {
		t.Fatal(status, *cmd)
	}
}

func TestArchivedRoomStillRequiresAccess(t *testing.T) {
	room := ownedChat()
	room.ArchivedAtISO = "2026-03-01T10:00:00Z"
	for _, tc := range []struct {
		name     string
		archived bson.D
		allow    bool
		err      error
		want     int
	}{
		{"lookup failed", mt.Failure(), true, nil, 503},
		{"no archive", mt.Rows(api.ChatCollection), true, nil, 404},
		{"invalid cutoff", mt.Rows(api.ChatCollection, api.Chat{OwnerUserID: "me", ArchivedAtISO: "bad"}), true, nil, 404},
		{"access unavailable", mt.Rows(api.ChatCollection, room), false, errors.New("unavailable"), 503},
		{"access revoked", mt.Rows(api.ChatCollection, room), false, nil, 404},
	} {
		t.Run(tc.name, func(t *testing.T) {
			c, cmd := chatFixture(t, mt.Rows(api.ChatCollection), tc.archived)
			c.Restrict = func(context.Context, *mongo.Database, *api.Chat, bson.M) (bool, error) { return tc.allow, tc.err }
			if snap, status := c.require(t.Context(), "chat", true); status != tc.want || snap.Viewer != nil || len(*cmd) != 2 {
				t.Fatal(snap, status, *cmd)
			}
		})
	}
}

func TestContactOperationFailureBeforePublish(t *testing.T) {
	change := api.Change{LeftUserID: "a", RightUserID: "b", RequestedBy: "a", Status: "pending", Message: "hello"}
	if err := (Directory{DB: mt.New(t).DB}).applyChatInvitation(t.Context(), change, nil); err == nil {
		t.Error("accepted invalid timestamp")
	}
	change.RequestedAtISO = "2026-01-02T03:04:05Z"
	change.GroupChatID = "g"
	replies := []bson.D{mt.Written(1), mt.Written(1)}
	for i := 0; i <= len(replies); i++ {
		db := mt.New(t, append(slices.Clone(replies[:i]), mt.Failure())...)
		if err := (Directory{DB: db.DB}).applyChatInvitation(t.Context(), change, nil); err == nil || len(db.Commands) != i+1 {
			t.Fatal(i, err, db.Commands)
		}
	}
}
