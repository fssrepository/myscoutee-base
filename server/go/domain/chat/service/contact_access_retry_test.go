package service

import (
	"context"
	"errors"
	"fmt"
	"slices"
	"testing"

	"github.com/fssrepository/myscoutee-base/server/go/domain/chat/api"
	"github.com/fssrepository/myscoutee-base/server/go/domain/chat/document"
	"github.com/fssrepository/myscoutee-base/server/go/domain/chat/dto"
	repo "github.com/fssrepository/myscoutee-base/server/go/domain/chat/repository"
	jobs "github.com/fssrepository/myscoutee-base/server/go/domain/notifications/service"
	mt "github.com/fssrepository/myscoutee-base/server/go/internal/mongotest"
	"go.mongodb.org/mongo-driver/v2/bson"
	"go.mongodb.org/mongo-driver/v2/mongo"
)

func TestContactDecisionGuards(t *testing.T) {
	users := mt.Rows("users", bson.M{"userId": "a"}, bson.M{"userId": "b"})
	pending := mt.Rows(repo.ContactOperations)
	decision := func(status string) bson.D {
		return mt.Rows(document.ChatAccessCollection, bson.M{"requestedBy": "a", "status": status, "version": int64(2)})
	}
	empty := mt.Rows(document.ChatAccessCollection)
	duplicate := bson.D{{Key: "ok", Value: 0}, {Key: "code", Value: 11000}, {Key: "errmsg", Value: "duplicate key"}}
	approve := dto.ContactChatAccessCommand{Action: "approve", Version: new(int64(2))}
	request := dto.ContactChatAccessCommand{Action: "request"}
	for _, tc := range []struct {
		name, actor, target string
		cmd                 dto.ContactChatAccessCommand
		want                int
		replies             []bson.D
	}{
		{"empty actor", "", "b", request, 401, nil},
		{"anonymous", "anonymousUser", "b", request, 401, nil},
		{"no target", "a", " ", request, 404, []bson.D{users}},
		{"self", "a", " a ", request, 404, []bson.D{users}},
		{"unknown actor", "c", "b", request, 404, []bson.D{users}},
		{"profiles unavailable", "a", "b", request, 503, []bson.D{mt.Failure()}},
		{"group requires invitation", "a", "b", dto.ContactChatAccessCommand{Action: " request ", GroupChatID: "group"}, 400, []bson.D{users}},
		{"queue unavailable", "b", "a", approve, 503, []bson.D{users, mt.Failure()}},
		{"queued operation failed", "b", "a", approve, 503, []bson.D{users, mt.Rows(repo.ContactOperations, bson.M{"state": "pending", "_id": "first"}), mt.Failure()}},
		{"access unavailable", "b", "a", approve, 503, []bson.D{users, pending, mt.Failure()}},
		{"event policy", "b", "a", approve, 409, []bson.D{users, pending, mt.Rows(document.ChatAccessCollection, bson.M{"eventId": "e"})}},
		{"no request", "b", "a", approve, 403, []bson.D{users, pending, empty}},
		{"wrong room", "b", "a", dto.ContactChatAccessCommand{Action: "approve", GroupChatID: "group"}, 403, []bson.D{users, pending, decision("pending")}},
		{"already approved", "b", "a", approve, 200, []bson.D{users, pending, decision("approved")}},
		{"already declined", "b", "a", dto.ContactChatAccessCommand{Action: "reject"}, 200, []bson.D{users, pending, decision("rejected")}},
		{"closed", "b", "a", approve, 409, []bson.D{users, pending, decision("archived")}},
		{"missing stored version", "b", "a", approve, 409, []bson.D{users, pending, mt.Rows(document.ChatAccessCollection, bson.M{"status": "pending", "requestedBy": "a"})}},
		{"missing command version", "b", "a", dto.ContactChatAccessCommand{Action: "approve"}, 409, []bson.D{users, pending, decision("pending")}},
		{"unknown action", "a", "b", dto.ContactChatAccessCommand{Action: "other"}, 400, []bson.D{users, pending, empty}},
		{"competing decision", "b", "a", approve, 409, []bson.D{users, pending, decision("pending"), mt.Value(bson.M{"actor": "a"})}},
		{"duplicate on reopen", "a", "b", request, 409, []bson.D{users, pending, decision("rejected"), duplicate}},
		{"reopen unavailable", "a", "b", request, 503, []bson.D{users, pending, decision("archived"), mt.Failure()}},
		{"previous operation completed", "a", "b", request, 200, []bson.D{users, mt.Rows(repo.ContactOperations, bson.M{"state": "pending", "_id": "first"}), mt.Value(nil), mt.Rows(repo.ContactOperations, bson.M{"state": "complete"}), decision("pending")}},
	} {
		t.Run(tc.name, func(t *testing.T) {
			db := mt.New(t, tc.replies...)
			c := Chats{Directory: Directory{DB: db.DB}}
			if got := c.ChangeChatAccess(t.Context(), tc.actor, tc.target, tc.cmd); got != tc.want || len(db.Commands) != len(tc.replies) {
				t.Fatalf("status %d, commands %v", got, db.Commands)
			}
		})
	}
}

func TestContactLeaseAndReceiptReplay(t *testing.T) {
	op := repo.ContactOperation{ID: "op", PairID: PairID("a", "b"), State: "pending", Lease: "mine", Actor: "a", Target: "b", Workspace: new("space")}
	receipt := api.Change{RequestedBy: "a", Status: "pending", Version: new(int64(1))}
	replay := op
	replay.Receipt = &receipt
	// A new block after saving the receipt suppresses delivery on replay.
	blocked := mt.Rows("users", bson.M{"userId": "b", "blockedUserIds": bson.A{"a"}})
	for _, tc := range []struct {
		name, state string
		want        int
		saved       string
		replies     []bson.D
	}{
		{"conflicted candidate", "conflict", 409, "", nil},
		{"leased elsewhere", "pending", 503, "", []bson.D{mt.Value(nil), mt.Rows(repo.ContactOperations)}},
		{"blocked before save", "pending", 409, "conflict", []bson.D{mt.Value(op), mt.Rows("users", bson.M{"userId": "a"}, bson.M{"userId": "b", "blockedUserIds": bson.A{"a"}}), mt.Written(1)}},
		{"accounts unavailable", "pending", 503, "pending", []bson.D{mt.Value(replay), mt.Failure(), mt.Written(1)}},
		{"account disappeared", "pending", 503, "pending", []bson.D{mt.Value(replay), mt.Written(0), mt.Rows("users"), mt.Written(1)}},
		{"notification lookup failed", "pending", 503, "pending", []bson.D{mt.Value(replay), mt.Written(1), mt.Failure(), mt.Written(1)}},
		{"already counted", "pending", 200, "complete", []bson.D{mt.Value(replay), mt.Written(0), mt.Rows("users", bson.M{"_id": "b"}), blocked, mt.Written(1)}},
		{"lease lost on finish", "pending", 503, "complete", []bson.D{mt.Value(replay), mt.Written(1), blocked, mt.Written(0)}},
	} {
		t.Run(tc.name, func(t *testing.T) {
			db := mt.New(t, tc.replies...)
			candidate := repo.ContactOperation{ID: op.ID, State: tc.state}
			got := processContact(t.Context(), jobs.Outbox{DB: db.DB}, candidate)
			if got != tc.want || len(db.Commands) != len(tc.replies) {
				t.Fatalf("status %d, commands %v", got, db.Commands)
			}
			if tc.saved == "" {
				return
			}
			last := db.Commands[len(db.Commands)-1].Lookup("updates", "0").Document()
			if last.Lookup("q", "lease").StringValue() != "mine" || last.Lookup("u", "$set", "state").StringValue() != tc.saved || last.Lookup("u", "$unset", "leaseUntil").Type == 0 {
				t.Fatal(last)
			}
			if tc.saved == "pending" && (last.Lookup("u", "$set", "lastFailure").StringValue() != "RETRYABLE" || last.Lookup("u", "$inc", "attempts").AsInt64() != 1) {
				t.Fatal(last)
			}
		})
	}
}

func TestBlockWriteFailuresStopBeforeRefresh(t *testing.T) {
	profiles := mt.Rows("users", bson.M{"userId": "a"}, bson.M{"userId": "b"})
	pair := bson.M{"_id": PairID("a", "b"), "leftUserId": "a", "rightUserId": "b", "status": "pending", "requestedBy": "b", "version": int64(2)}
	replies := []bson.D{profiles, mt.Written(1), mt.Rows(document.ChatAccessCollection, pair), mt.Rows(api.ChatCollection, ownedChat()), mt.Written(1), mt.Value(nil), mt.Written(1), mt.Written(1), mt.Written(0), mt.Written(0)}
	for i := 1; i <= len(replies); i++ {
		t.Run(fmt.Sprintf("failure_at_%d", i), func(t *testing.T) {
			db := mt.New(t, append(slices.Clone(replies[:i]), mt.Failure())...)
			c := Chats{Directory: Directory{DB: db.DB}}
			refreshed := false
			c.RefreshContactCounts = func(context.Context, *mongo.Database, string, string) error {
				refreshed = true
				return errors.New("refresh failed")
			}
			got := c.ChangeChatAccess(t.Context(), "a", "b", dto.ContactChatAccessCommand{Action: "block"})
			if got != 503 || len(db.Commands) != min(i+1, len(replies)) || refreshed != (i == len(replies)) {
				t.Fatalf("status %d, refreshed %t, commands %v", got, refreshed, db.Commands)
			}
		})
	}
}

func TestGroupApprovalPartialWrites(t *testing.T) {
	op := repo.ContactOperation{ID: "op", PairID: "group:" + PairID("a", "b"), Actor: "b", Target: "a", PreviousStatus: "pending", Lease: "mine",
		Change: api.Change{GroupChatID: "group", Status: "approved", RequestedBy: "a", LeftUserID: "a", RightUserID: "b", Version: new(int64(2)), DecidedAtISO: new("2026-01-02T03:04:05Z")}}
	room := api.Chat{ChatID: "group", OwnerUserID: "a", ChannelType: "contact", MemberIDs: []string{"a", "c"}}
	joined := room
	joined.ContactGroup = true
	joined.MemberIDs = []string{"a", "c", "b"}
	users := mt.Rows("users", bson.M{"userId": "a"}, bson.M{"userId": "b"}, bson.M{"userId": "c"})
	// Between saving the decision and delivering its notification a new block
	// can suppress the notification. The receipt and counter must still persist.
	replies := []bson.D{mt.Rows(api.ChatCollection, room), users, mt.Written(1), mt.Written(2),
		mt.Value(joined), mt.Written(1), mt.Written(1), mt.Rows(api.ChatCollection, joined), mt.Written(2), mt.Written(1),
		mt.Written(1), mt.Written(1), mt.Rows("users", bson.M{"userId": "a", "blockedUserIds": bson.A{"b"}})}
	for i, name := range []string{"room", "users", "permission", "expand", "join", "copy", "restore", "roster", "sync", "pending", "receipt", "counter", "notification", "success"} {
		t.Run(name, func(t *testing.T) {
			seq := slices.Clone(replies[:i])
			want := 200
			if i < len(replies) {
				seq = append(seq, mt.Failure())
				want = 503
			}
			db := mt.New(t, seq...)
			candidate := op
			if got := applyContact(t.Context(), jobs.Outbox{DB: db.DB}, &candidate); got != want || len(db.Commands) != len(seq) {
				t.Fatalf("status %d, commands %v", got, db.Commands)
			}
			if (candidate.Receipt != nil) != (i > 10) {
				t.Fatalf("receipt after %d writes: %v", i, candidate.Receipt)
			}
			if want == 200 {
				expand := db.Commands[3].Lookup("updates", "0").Document()
				if expand.Lookup("q", "contactGroup", "$ne").Boolean() != true || expand.Lookup("u", "$set", "groupCreatedBy").StringValue() != "a" || *candidate.Receipt.Version != 3 {
					t.Fatal(expand, candidate.Receipt)
				}
			}
		})
	}
	for _, tc := range []struct {
		name    string
		replies []bson.D
		want    int
	}{
		{"room disappeared", []bson.D{mt.Rows(api.ChatCollection)}, 409},
		{"different channel", []bson.D{mt.Rows(api.ChatCollection, api.Chat{ChannelType: "event"})}, 409},
		{"owner missing", []bson.D{mt.Rows(api.ChatCollection, room), mt.Rows("users", bson.M{"userId": "a"})}, 503},
		{"owner deleted", []bson.D{mt.Rows(api.ChatCollection, room), mt.Rows("users", bson.M{"userId": "a"}, bson.M{"userId": "b", "profileStatus": "deleted"})}, 503},
		{"workspace changed", []bson.D{mt.Rows(api.ChatCollection, room), mt.Rows("users", bson.M{"userId": "a", "workspaceGroupId": "g"}, bson.M{"userId": "b", "workspaceGroupId": "g"})}, 503},
		{"version changed", []bson.D{mt.Rows(api.ChatCollection, room), users, mt.Written(0), mt.Rows(document.ChatAccessCollection)}, 409},
	} {
		t.Run(tc.name, func(t *testing.T) {
			db := mt.New(t, tc.replies...)
			candidate := op
			if got := applyContact(t.Context(), jobs.Outbox{DB: db.DB}, &candidate); got != tc.want || candidate.Receipt != nil || len(db.Commands) != len(tc.replies) {
				t.Fatal(got, db.Commands)
			}
		})
	}
}

func TestGroupInviteBoundaries(t *testing.T) {
	ids := []string{"b", "c"}
	many := make([]string, 101)
	for i := range many {
		many[i] = fmt.Sprint(i)
	}
	users := mt.Rows("users", bson.M{"userId": "a"}, bson.M{"userId": "b"}, bson.M{"userId": "c"})
	approved := mt.Rows(document.ChatAccessCollection, bson.M{"status": "approved"})
	ready := []bson.D{users, mt.Rows(repo.ContactOperations), approved, mt.Rows(repo.ContactOperations), approved}
	for _, tc := range []struct {
		name, actor, room string
		ids               []string
		want              int
		replies           []bson.D
	}{
		{"empty actor", "", "room", ids, 401, nil},
		{"anonymous", "anonymousUser", "room", ids, 401, nil},
		{"blank room", "a", " ", ids, 400, nil},
		{"duplicate", "a", "room", []string{"b", " b "}, 400, nil},
		{"too many", "a", "room", many, 400, nil},
		{"users unavailable", "a", "room", ids, 503, []bson.D{mt.Failure()}},
		{"invite self", "a", "room", []string{"b", "a"}, 404, []bson.D{users}},
		{"second request unavailable", "a", "room", ids, 503, append(slices.Clone(ready[:3]), mt.Failure())},
		{"room unavailable", "a", "room", ids, 503, append(slices.Clone(ready), mt.Failure())},
		{"room missing", "a", "room", ids, 503, append(slices.Clone(ready), mt.Rows(api.ChatCollection))},
	} {
		t.Run(tc.name, func(t *testing.T) {
			db := mt.New(t, tc.replies...)
			got, room, status := InviteChatMembers(t.Context(), jobs.Outbox{DB: db.DB}, tc.actor, tc.room, tc.ids, "")
			if status != tc.want || got != nil || room != nil || len(db.Commands) != len(tc.replies) {
				t.Fatal(status, room, db.Commands)
			}
		})
	}
}

func TestChatAccessSnapshotVisibility(t *testing.T) {
	records := mt.Rows(document.ChatAccessCollection,
		bson.M{"_id": "expired", "eventId": "e", "leftUserId": "a", "rightUserId": "b", "status": "pending", "expiresAtIso": "2000-01-01T00:00:00Z"},
		bson.M{"_id": "closed", "eventId": "e", "leftUserId": "a", "rightUserId": "b", "status": "approved"},
		bson.M{"_id": "outgoing", "eventId": "e", "leftUserId": "b", "rightUserId": "a", "status": "pending"},
		bson.M{"_id": "active", "eventId": "e", "leftUserId": "a", "rightUserId": "b", "status": "pending", "requestedAtIso": "2026-02-01", "expiresAtIso": "2999-01-01T00:00:00Z"},
		bson.M{"_id": "archived", "leftUserId": "a", "rightUserId": "b", "status": "archived"},
		bson.M{"_id": "missing", "leftUserId": "x", "rightUserId": "b", "status": "pending"},
		bson.M{"_id": "group", "leftUserId": "b", "rightUserId": "a", "groupChatId": "g", "status": "approved", "requestedAtIso": "2026-01-01"})
	users := mt.Rows("users", bson.M{"userId": "a", "gender": "woman"}, bson.M{"userId": "b", "contactRequestsPending": 1, "blockedUserIds": bson.A{"z"}})
	for _, tc := range []struct {
		id, peer, group string
		want            int
		replies         []bson.D
	}{
		{"", "a", "g", 401, nil}, {"anonymousUser", "a", "g", 401, nil},
		{"b", "a", "g", 503, []bson.D{mt.Failure()}}, {"b", "a", "g", 503, []bson.D{records, mt.Failure()}},
		{"b", "a", "g", 503, []bson.D{records, users, mt.Failure()}},
		{"b", "a", "g", 200, []bson.D{records, users, mt.Rows(api.ChatCollection)}},
		{"b", "a", "other", 200, []bson.D{records, users}}, {"b", "other", "g", 200, []bson.D{records, users}},
	} {
		db := mt.New(t, tc.replies...)
		got, status := ChatAccessSnapshot(t.Context(), db.DB, tc.id, tc.peer, tc.group)
		if status != tc.want || len(db.Commands) != len(tc.replies) {
			t.Fatal(status, db.Commands)
		}
		if status == 200 && (got.Chat != nil || got.PendingCount != 1 || got.BlockedCount != 1 || len(got.Records) != 2 || got.Records[0].ID != "active" || got.Records[1].ID != "group" || got.Records[0].Contact.Gender != "woman") {
			t.Fatal(got)
		}
	}
}
