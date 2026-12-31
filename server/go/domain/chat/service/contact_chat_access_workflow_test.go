package service

import (
	"strings"
	"testing"
	"time"

	changes "github.com/fssrepository/myscoutee-base/server/go/common/config/mongo"
	"github.com/fssrepository/myscoutee-base/server/go/domain/chat/api"
	"github.com/fssrepository/myscoutee-base/server/go/domain/chat/document"
	"github.com/fssrepository/myscoutee-base/server/go/domain/chat/dto"
	repo "github.com/fssrepository/myscoutee-base/server/go/domain/chat/repository"
	jobs "github.com/fssrepository/myscoutee-base/server/go/domain/notifications/service"
	mt "github.com/fssrepository/myscoutee-base/server/go/internal/mongotest"
	"go.mongodb.org/mongo-driver/v2/bson"
)

func TestDirectChatRequestMessageLimit(t *testing.T) {
	for _, size := range []int{160, 161} {
		db := mt.New(t, mt.Rows("users", bson.M{"userId": "a"}, bson.M{"userId": "b"}),
			mt.Rows(repo.ContactOperations), mt.Rows(document.ChatAccessCollection),
			mt.Value(bson.M{"actor": "a", "target": "b", "state": "complete", "change": bson.M{"requestedBy": "a", "status": "pending"}}))
		status := (Chats{Directory: Directory{DB: db.DB}}).ChangeChatAccess(t.Context(), "a", "b", dto.ContactChatAccessCommand{Action: "request", Message: strings.Repeat("á", size)})
		if size == 160 && status != 200 || size == 161 && (status != 400 || len(db.Commands) != 3) {
			t.Fatal(size, status, len(db.Commands))
		}
	}
}

func TestDirectChatRequestWithoutSavedContact(t *testing.T) {
	users := mt.Rows("users", bson.M{"userId": "a"}, bson.M{"userId": "b"})
	id := PairID("a", "b")
	// Return a completed operation to exercise scheduling independently of delivery.
	done := bson.M{"actor": "a", "target": "b", "state": "complete", "change": bson.M{"requestedBy": "a", "status": "pending"}}
	db := mt.New(t, users, mt.Rows("contactAccessOperations"), mt.Rows(document.ChatAccessCollection),
		mt.Value(done))
	status := (Chats{Directory: Directory{DB: db.DB}}).ChangeChatAccess(t.Context(), "a", "b", dto.ContactChatAccessCommand{Action: "request"})
	if status != 200 || len(db.Commands) != 4 {
		t.Fatalf("request status %d, commands %d", status, len(db.Commands))
	}
	op := db.Commands[3].Lookup("update", "$setOnInsert").Document()
	if op.Lookup("pairId").StringValue() != id || op.Lookup("change", "status").StringValue() != "pending" ||
		op.Lookup("change", "requestedBy").StringValue() != "a" || op.Lookup("contact").Type != 0 {
		t.Fatal("expected only a chat request, got", op)
	}
}

func TestDirectChatDecisionCapturesPendingStateForReplay(t *testing.T) {
	users := mt.Rows("users", bson.M{"userId": "a"}, bson.M{"userId": "b"})
	current := bson.M{"requestedBy": "a", "status": "pending", "version": int64(2)}
	done := bson.M{"actor": "b", "target": "a", "state": "complete",
		"change": bson.M{"requestedBy": "a", "status": "approved", "version": int64(2)}}
	db := mt.New(t, users, mt.Rows(repo.ContactOperations), mt.Rows(document.ChatAccessCollection, current), mt.Value(done))
	status := (Chats{Directory: Directory{DB: db.DB}}).ChangeChatAccess(t.Context(), "b", "a", dto.ContactChatAccessCommand{Action: "approve", Version: new(int64(2))})
	if status != 200 || len(db.Commands) != 4 {
		t.Fatalf("approval status %d, commands %d", status, len(db.Commands))
	}
	op := db.Commands[3].Lookup("update", "$setOnInsert").Document()
	if op.Lookup("previousStatus").StringValue() != "pending" || op.Lookup("change", "status").StringValue() != "approved" {
		t.Fatal("expected the pending to approved transition", op)
	}
}

func TestDirectChatRequestRetryAndDecisionGuards(t *testing.T) {
	for _, tc := range []struct {
		name, actor, target, action string
		want                        int
	}{
		{"duplicate", "a", "b", "request", 200},
		{"reciprocal request", "b", "a", "request", 200},
		{"sender cannot approve", "a", "b", "approve", 403},
		{"sender cannot reject", "a", "b", "reject", 403},
		{"stale approval", "b", "a", "approve", 409},
		{"stale rejection", "b", "a", "reject", 409},
	} {
		t.Run(tc.name, func(t *testing.T) {
			db := mt.New(t, mt.Rows("users", bson.M{"userId": "a"}, bson.M{"userId": "b"}),
				mt.Rows("contactAccessOperations"), mt.Rows(document.ChatAccessCollection,
					bson.M{"requestedBy": "a", "status": "pending", "version": int64(2)}))
			status := (Chats{Directory: Directory{DB: db.DB}}).ChangeChatAccess(t.Context(), tc.actor, tc.target, dto.ContactChatAccessCommand{Action: tc.action, Version: new(int64(1))})
			if status != tc.want || len(db.Commands) != 3 {
				t.Fatalf("status %d, commands %d, want %d and only the three initial reads", status, len(db.Commands), tc.want)
			}
		})
	}
}

func TestChatContactCannotExposePrivateMethodsAcrossWorkspaces(t *testing.T) {
	owner := bson.M{"workspaceGroupId": "group"}
	peer := bson.M{"workspaceGroupId": "group", "userId": "peer", "name": "Alice", "images": bson.A{"avatar"}, "email": "private", "phone": "private"}
	if !availablePeer(owner, peer) {
		t.Fatal("available peer rejected")
	}
	contact := chatContact(peer, "requested", new("approved"))
	if contact.ID != "peer" || contact.AvatarURL != "avatar" || contact.CreatedAtISO != "requested" || contact.UpdatedAtISO != "approved" || contact.Methods == nil || len(contact.Methods) != 0 {
		t.Fatalf("contact %+v", contact)
	}
	for _, blocked := range []bson.M{nil, {"workspaceGroupId": "other"}, {"workspaceGroupId": "group", "deletedAtIso": "now"}, {"workspaceGroupId": "group", "profileStatus": "Deleted"}} {
		if availablePeer(owner, blocked) {
			t.Fatalf("unavailable peer %+v", blocked)
		}
	}
}

func TestDirectChatInvitationKeepsOneRoomBeforeAndAfterAcceptance(t *testing.T) {
	for _, status := range []string{"pending", "approved", "rejected"} {
		t.Run(status, func(t *testing.T) {
			const roomID = "c-contact-YQpi.3"
			replies := []bson.D{mt.Rows("users", bson.M{"userId": "a", "name": "Alice"}, bson.M{"userId": "b", "name": "Bob"}), mt.Written(1)}
			op := repo.ContactOperation{PairID: PairID("a", "b"), Actor: "b", Target: "a",
				Change: api.Change{LeftUserID: "a", RightUserID: "b", RequestedBy: "a", Status: status, RequestedAtISO: "2026-12-27T20:00:00Z", Message: "First", Version: new(int64(2))}}
			switch status {
			case "pending":
				op.Actor, op.Target, op.Change.Version = "a", "b", new(int64(1))
				replies = append(replies, mt.Written(1), mt.Written(1))
			case "rejected":
				replies = append(replies, mt.Written(1))
			case "approved":
				replies = append([]bson.D{mt.Rows(api.ChatCollection, api.Chat{ChannelType: "contact", OwnerUserID: "a", MemberIDs: []string{"a"}})}, replies...)
				replies = append(replies, mt.Value(api.Chat{ChatID: roomID, OwnerUserID: "a", MemberIDs: []string{"a", "b"}, LastMessage: "Third", LastSenderID: "a"}), mt.Written(1))
			}
			// Stop at the operation boundary before publishing notifications.
			db := mt.New(t, append(replies, mt.Failure())...)
			if got := applyContact(t.Context(), jobs.Outbox{DB: db.DB}, &op); got != 503 || len(db.Commands) != len(replies)+1 {
				t.Fatal(got, len(db.Commands))
			}
			last := db.Commands[len(replies)]
			if last.Lookup("update").StringValue() != repo.ContactOperations || last.Lookup("updates", "0", "u", "$set", "receipt", "status").StringValue() != status {
				t.Fatal(last)
			}
			if status == "rejected" {
				if db.Commands[2].Lookup("updates", "0", "u", "$pull", "pendingMemberIds").StringValue() != "b" {
					t.Fatal(db.Commands[2])
				}
				return
			}
			fields := db.Commands[len(replies)-1].Lookup("updates", "0", "u", "$setOnInsert").Document()
			if status == "approved" && (fields.Lookup("createdBy").Type != 0 || fields.Lookup("createdAtIso").Type != 0) {
				t.Fatalf("unknown creation history was inferred from the invitation: %v", fields)
			}
			if fields.Lookup("id").StringValue() != roomID {
				t.Fatal(fields)
			}
			if status == "pending" {
				if db.Commands[3].Lookup("updates", "0", "u", "$addToSet", "pendingMemberIds").StringValue() != "b" {
					t.Fatal(db.Commands[3])
				}
				opening := db.Commands[2].Lookup("updates", "0", "u", "$setOnInsert").Document()
				if opening.Lookup("_id").StringValue() != document.MessageID(roomID, roomID+"-request") || opening.Lookup("text").StringValue() != "First" || opening.Lookup("senderAvatar", "id").StringValue() != "a" {
					t.Fatal(opening)
				}
				members, _ := fields.Lookup("memberIds").Array().Values()
				if fields.Lookup("ownerUserId").StringValue() != "a" || len(members) != 1 || members[0].StringValue() != "a" || fields.Lookup("title").StringValue() != "Bob" {
					t.Fatal(fields)
				}
			} else if fields.Lookup("ownerUserId").StringValue() != "b" || fields.Lookup("lastMessage").StringValue() != "Third" || fields.Lookup("title").StringValue() != "Alice" {
				t.Fatal(fields)
			}
		})
	}
}

func TestInviteChatMembersSharesOneRoomAcrossIndependentRequests(t *testing.T) {
	replies := []bson.D{mt.Rows("users", bson.M{"userId": "a"}, bson.M{"userId": "b"}, bson.M{"userId": "c"})}
	for _, id := range []string{"b", "c"} {
		replies = append(replies, mt.Rows(repo.ContactOperations), mt.Rows(document.ChatAccessCollection),
			mt.Value(bson.M{"actor": "a", "target": id, "state": "complete", "change": bson.M{"requestedBy": "a", "status": "pending"}}))
	}
	db := mt.New(t, append(replies, mt.Rows(api.ChatCollection, api.Chat{ChatID: "group", OwnerUserID: "a", MemberIDs: []string{"a"}}))...)
	ids, chat, status := InviteChatMembers(t.Context(), jobs.Outbox{DB: db.DB}, "a", "room", []string{"b", "c", "b"}, "  Hello  ")
	if status != 200 || len(ids) != 2 || chat["id"] != "group" {
		t.Fatal(status, ids, chat)
	}
	room := db.Commands[7].Lookup("filter", "id").StringValue()
	for i, peer := range ids {
		op := db.Commands[3+i*3].Lookup("update", "$setOnInsert").Document()
		if room == "" || op.Lookup("pairId").StringValue() != room+":"+PairID("a", peer) || op.Lookup("change", "groupChatId").StringValue() != room || op.Lookup("change", "message").StringValue() != "Hello" || op.Lookup("change", "status").StringValue() != "pending" {
			t.Fatal(op)
		}
	}
}

func TestGroupChatJoiningPreservesAcceptedMembers(t *testing.T) {
	db := mt.New(t, mt.Value(api.Chat{MemberIDs: []string{"a", "b", "c"}, LastMessage: "Last", CreatedBy: "b", CreatedAtISO: "start", GroupCreatedBy: "b", GroupCreatedAtISO: "group-start", ContactGroup: true}), mt.Written(1), mt.Written(1),
		mt.Rows(api.ChatCollection, api.Chat{MemberIDs: []string{"a", "b", "c", "d"}}), mt.Written(2), mt.Written(1))
	change := api.Change{GroupChatID: "group", RequestedBy: "a", RequestedAtISO: "invite", LeftUserID: "a", RightUserID: "c", Status: "approved"}
	if err := (Directory{DB: db.DB}).applyChatInvitation(t.Context(), change, map[string]bson.M{"a": {"name": "Alice"}}); err != nil {
		t.Fatal(err)
	}
	restore := db.Commands[2].Lookup("updates", "0").Document()
	if restore.Lookup("q", "archivedAtIso", "$ne").Type != bson.TypeNull || restore.Lookup("u", "$unset", "archivedAtIso").Type == 0 {
		t.Fatal(restore)
	}
	if db.Commands[5].Lookup("updates", "0", "u", "$pull", "pendingMemberIds").StringValue() != "c" {
		t.Fatal(db.Commands[5])
	}
	merged, _ := db.Commands[4].Lookup("updates", "0", "u", "$addToSet", "memberIds", "$each").Array().Values()
	if len(merged) != 4 || merged[3].StringValue() != "d" {
		t.Fatal(merged)
	}
	fields := db.Commands[1].Lookup("updates", "0", "u", "$setOnInsert").Document()
	members, _ := fields.Lookup("memberIds").Array().Values()
	if fields.Lookup("createdBy").StringValue() != "b" || fields.Lookup("createdAtIso").StringValue() != "start" ||
		fields.Lookup("groupCreatedBy").StringValue() != "b" || fields.Lookup("groupCreatedAtIso").StringValue() != "group-start" ||
		fields.Lookup("invitedAtIso").StringValue() != "invite" {
		t.Fatal(fields)
	}
	if len(members) != 3 || fields.Lookup("invitedByUserId").StringValue() != "a" || fields.Lookup("ownerUserId").StringValue() != "c" || fields.Lookup("lastMessage").StringValue() != "Last" || !fields.Lookup("contactGroup").Boolean() {
		t.Fatal(fields)
	}
}

func TestChatAccessSnapshotReturnsOnlyTheApprovedRoomToTheRecipient(t *testing.T) {
	approved := mt.Rows(document.ChatAccessCollection, bson.M{"_id": "1:ab", "leftUserId": "a", "rightUserId": "b", "status": "approved", "requestedBy": "a"})
	users := mt.Rows("users", bson.M{"userId": "a", "name": "Alice"}, bson.M{"userId": "b", "name": "Bob"})
	db := mt.New(t, approved, users)
	if snapshot, status := ChatAccessSnapshot(t.Context(), db.DB, "b", "", ""); status != 200 || snapshot.Chat != nil || len(db.Commands) != 2 {
		t.Fatal(status, snapshot, len(db.Commands))
	}
	rows := mt.Rows(api.ChatCollection, api.Chat{ChatID: "direct", OwnerUserID: "a", Title: "Bob"},
		api.Chat{ChatID: "direct", OwnerUserID: "b", Title: "Alice", ChannelType: "contact", MemberIDs: []string{"a", "b"}})
	db = mt.New(t, approved, users, rows)
	snapshot, status := ChatAccessSnapshot(t.Context(), db.DB, "b", "a", "")
	if status != 200 || snapshot.Chat["id"] != "direct" || snapshot.Chat["title"] != "Alice" {
		t.Fatal(status, snapshot)
	}
}

func TestChatAccessSnapshotPendingRoomIsOnlyForTheRequester(t *testing.T) {
	request := mt.Rows(document.ChatAccessCollection, bson.M{"_id": "1:ab", "leftUserId": "a", "rightUserId": "b", "requestedBy": "a", "version": int64(0), "message": "First", "status": "pending"})
	users := mt.Rows("users", bson.M{"userId": "a"}, bson.M{"userId": "b"})
	db := mt.New(t, request, users, mt.Rows(api.ChatCollection, api.Chat{ChatID: "c-contact-YQpi.1", OwnerUserID: "a", MemberIDs: []string{"a"}}))
	snapshot, status := ChatAccessSnapshot(t.Context(), db.DB, "a", "b", "")
	if status != 200 || snapshot.Chat["id"] != "c-contact-YQpi.1" || db.Commands[2].Lookup("filter", "id").StringValue() != "c-contact-YQpi.1" {
		t.Fatal(status, snapshot)
	}
	db = mt.New(t, request, users)
	snapshot, status = ChatAccessSnapshot(t.Context(), db.DB, "b", "a", "")
	if status != 200 || snapshot.Chat != nil || len(snapshot.Records) != 1 || snapshot.Records[0].Message != "First" || len(db.Commands) != 2 {
		t.Fatal(status, snapshot)
	}
}

func TestPersonalBlockPreventsChatRequestsAndDecisions(t *testing.T) {
	for _, actor := range []string{"a", "b"} {
		target := map[string]string{"a": "b", "b": "a"}[actor]
		users := mt.Rows("users", bson.M{"userId": "a", "blockedUserIds": bson.A{"b"}}, bson.M{"userId": "b"}, bson.M{"userId": "c"})
		for _, action := range []string{"request", "approve"} {
			db := mt.New(t, users)
			status := (Chats{Directory: Directory{DB: db.DB}}).ChangeChatAccess(t.Context(), actor, target, dto.ContactChatAccessCommand{Action: action})
			if status != 404 || len(db.Commands) != 1 || db.Commands[0].Lookup("projection", "blockedUserIds").Type == 0 {
				t.Fatalf("%s %s: %d, commands %d", actor, action, status, len(db.Commands))
			}
		}
		db := mt.New(t, users)
		_, _, status := InviteChatMembers(t.Context(), jobs.Outbox{DB: db.DB}, actor, "room", []string{"c", target}, "")
		if status != 404 || len(db.Commands) != 1 {
			t.Fatalf("group %s: %d, commands %d", actor, status, len(db.Commands))
		}
	}
}

func TestPersonalBlockConflictsWithQueuedInvitation(t *testing.T) {
	db := mt.New(t, mt.Rows("users", bson.M{"userId": "a"}, bson.M{"userId": "b", "blockedUserIds": bson.A{"a"}}))
	if status := applyContact(t.Context(), jobs.Outbox{DB: db.DB}, &repo.ContactOperation{Actor: "a", Target: "b"}); status != 409 || len(db.Commands) != 1 {
		t.Fatalf("status %d, commands %d", status, len(db.Commands))
	}
}

func TestGroupChatInvitationTracksPendingOnRoomCopies(t *testing.T) {
	db := mt.New(t, mt.Written(1), mt.Written(1), mt.Written(1))
	d := Directory{DB: db.DB}
	change := api.Change{GroupChatID: "room", RequestedBy: "b", LeftUserID: "a", RightUserID: "b", Status: "pending"}
	for _, status := range []string{"pending", "rejected"} {
		change.Status = status
		if err := d.applyChatInvitation(t.Context(), change, map[string]bson.M{"b": {"name": "B"}}); err != nil {
			t.Fatal(err)
		}
	}
	for i, op := range []string{"$addToSet", "$addToSet", "$pull"} {
		update := db.Commands[i].Lookup("updates", "0", "u").Document()
		if update.Lookup(op, "pendingMemberIds").StringValue() != "a" || update.Lookup("$addToSet", "memberIds").Type != 0 {
			t.Fatal(update)
		}
	}
}

func TestGroupChatBlockBetweenInviteesOrExistingMemberPreventsWrite(t *testing.T) {
	for _, blocked := range []string{"b", "c"} {
		by := map[string]string{"b": "c", "c": "b"}[blocked]
		users := mt.Rows("users", bson.M{"userId": "a"}, bson.M{"userId": by, "blockedUserIds": bson.A{blocked}}, bson.M{"userId": blocked})
		db := mt.New(t, users)
		_, _, status := InviteChatMembers(t.Context(), jobs.Outbox{DB: db.DB}, "a", "new", []string{"b", "c"}, "")
		if status != 404 || len(db.Commands) != 1 {
			t.Fatal(status, db.Commands)
		}
		db = mt.New(t, users)
		_, status = RequestRoomMembers(t.Context(), jobs.Outbox{DB: db.DB}, "a", "room", []string{"a", "b"}, []string{"c"}, "")
		if status != 404 || len(db.Commands) != 1 {
			t.Fatal(status, db.Commands)
		}
		filter := db.Commands[0].Lookup("filter", "userId", "$in").Array()
		ids, _ := filter.Values()
		if len(ids) != 3 {
			t.Fatal(filter)
		}
	}
}

func TestGroupChatApprovalChecksCurrentMembersBeforeWriting(t *testing.T) {
	for _, group := range []string{"room", ""} {
		db := mt.New(t, mt.Rows(api.ChatCollection, api.Chat{ChannelType: "contact", MemberIDs: []string{"a", "b"}}),
			mt.Rows("users", bson.M{"userId": "a"}, bson.M{"userId": "b", "blockedUserIds": bson.A{"c"}}, bson.M{"userId": "c"}))
		change := api.Change{GroupChatID: group, RequestedBy: "a", LeftUserID: "a", RightUserID: "c", Status: "approved", Version: new(int64(0))}
		op := repo.ContactOperation{Actor: "c", Target: "a", Change: change}
		if status := applyContact(t.Context(), jobs.Outbox{DB: db.DB}, &op); status != 409 || len(db.Commands) != 2 {
			t.Fatal(status, db.Commands)
		}
		if db.Commands[0].Lookup("filter", "ownerUserId").StringValue() != "a" {
			t.Fatal(db.Commands[0])
		}
	}
}

func TestPendingContactRefreshAndDuplicateConflict(t *testing.T) {
	ctx := t.Context()
	next := time.Now().UTC().Truncate(time.Millisecond).Add(time.Hour)
	db := mt.New(t, mt.Failure(), mt.Rows(repo.ContactOperations, bson.M{"_id": "pending", "state": "pending"}), mt.Value(bson.M{"state": "complete"}), mt.Rows(repo.ContactOperations, bson.M{"due": next}))
	box := jobs.Outbox{DB: db.DB}
	WatchContactAccess(new(changes.Changes), box)
	sub := contactSubscription(box)
	if _, err := sub.Run(ctx); err == nil {
		t.Fatal("missing query failure")
	}
	if at, err := sub.Run(ctx); err != nil || !at.Equal(next) || len(db.Commands) != 4 {
		t.Fatal(at, err, len(db.Commands))
	}
	duplicate := bson.D{{Key: "ok", Value: 0}, {Key: "code", Value: 11000}, {Key: "errmsg", Value: "duplicate key"}}
	users := mt.Rows("users", bson.M{"userId": "a"}, bson.M{"userId": "b"})
	op := repo.ContactOperation{Actor: "a", Target: "b", PairID: "pair", Change: api.Change{RequestedBy: "a", Status: "pending"}}
	for _, tc := range []struct {
		read   bson.D
		status int
	}{{mt.Rows("permissions"), 409}, {mt.Failure(), 503}} {
		db := mt.New(t, users, duplicate, tc.read)
		if status := applyContact(ctx, jobs.Outbox{DB: db.DB}, &op); status != tc.status || len(db.Commands) != 3 {
			t.Fatal(status, len(db.Commands))
		}
	}
}
func TestExistingRoomConflictsAndNewMemberInsertion(t *testing.T) {
	if roomBlockConflict(map[string]bson.M{"a": {"blockedUserIds": bson.A{"missing", "b"}}, "b": {}, "c": {}}, []string{"c"}) {
		t.Fatal("unrelated block prevented joining")
	}
	room := api.Chat{MemberIDs: []string{"a", "b"}, ContactGroup: true}
	db := mt.New(t, mt.Value(room), mt.Written(0), mt.Rows("chats", room), mt.Written(2), mt.Written(1))
	change := api.Change{GroupChatID: "group", RequestedBy: "a", LeftUserID: "a", RightUserID: "b", Status: "approved"}
	if err := (Directory{DB: db.DB}).applyChatInvitation(t.Context(), change, nil); err != nil || len(db.Commands) != 5 || db.Commands[2].Lookup("find").Type == 0 {
		t.Fatal(err, len(db.Commands))
	}
}
