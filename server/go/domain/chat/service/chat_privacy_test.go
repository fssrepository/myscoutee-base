package service

import (
	"context"
	"encoding/json"
	"go.mongodb.org/mongo-driver/v2/bson"
	"slices"
	"strconv"
	"testing"

	"github.com/fssrepository/myscoutee-base/server/go/domain/chat/document"
	media "github.com/fssrepository/myscoutee-base/server/go/domain/media/service"
	mt "github.com/fssrepository/myscoutee-base/server/go/internal/mongotest"
)

func TestScrubSentMessageAndPreserveDeletionTime(t *testing.T) {
	m := document.ChatMessage{
		ID: "message", Sender: "Alice", Text: "private", PreviousText: []document.ChatMessageText{{Text: "earlier"}},
		SenderAvatar:   &document.ChatAvatarRecord{ID: "alice", Initials: "AL", Gender: "female"},
		Attachments:    []document.ChatMessageAttachmentRecord{{Type: "image", URL: "photo"}},
		ReadBy:         []document.ChatReadAvatarRecord{{ID: "bob"}},
		Reactions:      []document.ChatMessageReactionRecord{{UserID: "bob"}},
		PinnedByUserID: "bob", PinnedAtISO: "earlier", EditedAtISO: "earlier",
	}
	if !scrubMessage(&m, "alice", "first") {
		t.Fatal("sent message was left unchanged")
	}
	if m.ID != "message" || m.Sender != "Deleted user" || m.SenderAvatar.Initials != "DU" || m.SenderAvatar.Gender != "deleted" || m.Text != "" || len(m.PreviousText) != 0 {
		t.Fatal("message identity or redaction did not match the deleted sender")
	}
	if len(m.Attachments)+len(m.ReadBy)+len(m.Reactions) != 0 || m.PinnedByUserID != "" || m.PinnedAtISO != "" || m.EditedAtISO != "" {
		t.Fatal("personal data or activity remained on a deleted message")
	}
	scrubMessage(&m, "alice", "retry")
	if m.DeletedAtISO != "first" || m.DeletedByUserID != "alice" || m.DeletedByName != "Deleted user" {
		t.Fatal("retry changed the original deletion record")
	}
}

func TestScrubOtherMessageRemovesOnlyDepartingMemberActivity(t *testing.T) {
	m := document.ChatMessage{
		SenderAvatar: &document.ChatAvatarRecord{ID: "bob"}, Text: "keep me",
		PinnedAtISO: "earlier", PinnedByUserID: "alice",
		ReadBy:      []document.ChatReadAvatarRecord{{ID: "alice"}, {ID: "carol"}},
		Reactions:   []document.ChatMessageReactionRecord{{UserID: "alice"}, {UserID: "carol"}},
		Attachments: []document.ChatMessageAttachmentRecord{{Type: "poll", Description: `{"options":[{"votes":[{"userId":"alice"},{"userId":"alice2"}]},{"votes":[{"userId":"alice"}]}]}`}},
	}
	if !scrubMessage(&m, "alice", "now") || m.Text != "keep me" || m.DeletedAtISO != "" || m.PinnedByUserID != "" || m.PinnedAtISO != "" {
		t.Fatal("message or pin was not handled correctly")
	}
	var poll struct {
		Options []struct{ Votes []struct{ UserID string } }
	}
	if err := json.Unmarshal([]byte(m.Attachments[0].Description), &poll); err != nil {
		t.Fatal(err)
	}
	if len(poll.Options) != 2 || len(poll.Options[0].Votes) != 1 || poll.Options[0].Votes[0].UserID != "alice2" || len(poll.Options[1].Votes) != 0 {
		t.Fatal("remaining poll options and votes do not match")
	}
	m.RefreshMessageSearchFields()
	if !slices.Equal(m.MessageReadByUserIDs, []string{"carol"}) || !slices.Equal(m.MessageReactionUserIDs, []string{"carol"}) || !slices.Equal(m.PollVoterUserIDs, []string{"alice2"}) {
		t.Fatal("search fields still include the deleted user or lost another member")
	}
	if scrubMessage(&m, "alice", "retry") {
		t.Fatal("repeated cleanup modified another member's message")
	}
}

type purgeStore struct {
	media.ObjectStore
	deleted []string
	failure error
}

func (s *purgeStore) Delete(_ context.Context, key string) error {
	s.deleted = append(s.deleted, key)
	return s.failure
}

func TestPurgeMessagesRemovesMediaAndRedactsQuotesInTheSameRoom(t *testing.T) {
	sent := document.ChatMessage{MongoID: "original", ID: "sent", ChatID: "room",
		SenderAvatar: &document.ChatAvatarRecord{ID: "alice"},
		Attachments: []document.ChatMessageAttachmentRecord{
			{Type: "image", URL: "/api/media/private?key=photo", PreviewURL: "/api/media/private?key=preview"},
			{Type: "voice", URL: "/api/media/private?key=voice"},
		}}
	other := document.ChatMessage{MongoID: "other", ID: "other", ChatID: "room",
		SenderAvatar: &document.ChatAvatarRecord{ID: "bob"},
		Attachments:  []document.ChatMessageAttachmentRecord{{Type: "image", URL: "/api/media/private?key=keep"}}}
	c, commands := chatFixture(t, chatRows(document.ChatMessageCollection, sent, other), mt.Written(1), mt.Written(2))
	store := &purgeStore{}
	if err := purgeMessages(t.Context(), c.DB, media.Storage{Store: store}, "room", "alice", "now"); err != nil {
		t.Fatal(err)
	}
	if !slices.Equal(store.deleted, []string{"photo", "preview", "voice"}) || len(*commands) != 3 {
		t.Fatalf("unexpected media or writes: %v, %v", store.deleted, *commands)
	}
	update := (*commands)[2].Lookup("updates", "0").Document()
	ids := update.Lookup("q", "replyTo.id", "$in").Array()
	_, extra := ids.IndexErr(1)
	if update.Lookup("q", "chatId").StringValue() != "room" || ids.Index(0).StringValue() != "sent" ||
		extra == nil || !update.Lookup("multi").Boolean() ||
		update.Lookup("u", "$set", "replyTo.text").StringValue() != unavailableQuote ||
		update.Lookup("u", "$set", "replyTo.sender").StringValue() != deletedSender ||
		update.Lookup("u", "$unset", "replyTo.senderId").Type == 0 {
		t.Fatalf("unexpected quote redaction: %v", update)
	}
}

func TestPurgeUserChatActivityHandlesEachRoomOnce(t *testing.T) {
	distinct := func(ids ...string) bson.D { return bson.D{{Key: "ok", Value: 1}, {Key: "values", Value: ids}} }
	storage := media.Storage{}
	if err := PurgeUserChatActivity(t.Context(), nil, storage, " "); err != nil {
		t.Fatal(err)
	}
	latest := messageRow("peer")
	replies := []bson.D{mt.Written(1), distinct("chat"), distinct("chat", "other")}
	for _, page := range []bson.D{mt.Rows("messages", latest), mt.Rows("messages")} {
		replies = append(replies, mt.Rows("messages"), mt.Written(1), mt.Written(1), page, mt.Written(1), mt.Written(1))
	}
	for i := range replies[:9] {
		db := mt.New(t, append(slices.Clone(replies[:i]), mt.Failure())...)
		if err := PurgeUserChatActivity(t.Context(), db.DB, storage, "me"); err == nil || len(db.Commands) != i+1 {
			t.Fatalf("failure at %d: %v, %d commands", i, err, len(db.Commands))
		}
	}
	db := mt.New(t, replies...)
	if err := PurgeUserChatActivity(t.Context(), db.DB, storage, " me "); err != nil || len(db.Commands) != len(replies) {
		t.Fatal(err, db.Commands)
	}
	for i, id := range []string{"chat", "other"} {
		offset := 3 + 6*i
		if db.Commands[offset].Lookup("filter", "chatId").StringValue() != id {
			t.Fatal(db.Commands[offset])
		}
		pull := db.Commands[offset+1].Lookup("updates", "0", "u", "$pull", "memberIds")
		owner := db.Commands[offset+2].Lookup("updates", "0", "u", "$set", "ownerUserId")
		if pull.StringValue() != "me" || owner.StringValue() != "deleted-user" {
			t.Fatal(pull, owner)
		}
		preview := db.Commands[offset+4].Lookup("updates", "0", "u", "$set").Document()
		if preview.Lookup("lastSenderId").StringValue() != []string{"peer", ""}[i] || preview.Lookup("lastMessageId").StringValue() != []string{"m", ""}[i] {
			t.Fatal(preview)
		}
		archived := db.Commands[offset+5].Lookup("updates", "0").Document()
		if archived.Lookup("q", "archivedAtIso", "$ne").Type != bson.TypeNull || archived.Lookup("u", "$set", "lastMessage").StringValue() != unavailableQuote {
			t.Fatal(archived)
		}
	}
}

func TestPurgePageContinuationAndMissingSender(t *testing.T) {
	page := make([]any, 100)
	for i := range page {
		page[i] = document.ChatMessage{ID: strconv.Itoa(i + 100)}
	}
	f := mt.New(t, mt.Rows("messages", page...), mt.Rows("messages"))
	if err := purgeMessages(t.Context(), f.DB, media.Storage{}, "chat", "user", "now"); err != nil || f.Commands[1].Lookup("filter", "id", "$gt").StringValue() != "199" {
		t.Fatal(err)
	}
	ids := bson.D{{Key: "ok", Value: 1}, {Key: "values", Value: bson.A{"chat"}}}
	f = mt.New(t, mt.Written(1), ids, ids, mt.Rows("messages"), mt.Written(1), mt.Written(1), mt.Rows("messages", bson.M{"id": "system"}), mt.Written(1), mt.Written(1))
	if err := PurgeUserChatActivity(t.Context(), f.DB, media.Storage{}, "user"); err != nil || f.Commands[7].Lookup("updates", "0", "u", "$set", "lastSenderId").StringValue() != "" {
		t.Fatal(err)
	}
}

func TestPurgeStopsOnMediaBulkAndQuoteErrors(t *testing.T) {
	m := messageRow("user")
	m.Attachments = []document.ChatMessageAttachmentRecord{{Type: "image", URL: "/api/media/private?key=photo"}}
	batch := mt.Rows("messages", m)
	for i, replies := range [][]bson.D{{batch}, {batch, mt.Failure()}, {batch, mt.Written(1), mt.Failure()}} {
		store := &purgeStore{}
		if i == 0 {
			store.failure = context.Canceled
		}
		f := mt.New(t, replies...)
		if err := purgeMessages(t.Context(), f.DB, media.Storage{Store: store}, "chat", "user", "now"); err == nil || len(f.Commands) != len(replies) {
			t.Fatal(i, err, len(f.Commands))
		}
	}
	a := document.ChatMessageAttachmentRecord{Description: "{user"}
	if removeVotes(&a, "other") || removeVotes(&a, "user") {
		t.Fatal("changed invalid poll")
	}
	poll := map[string]any{"invalid": make(chan int), "options": []any{map[string]any{"votes": []any{map[string]any{"userId": "user"}}}}}
	if removePollVotes(&a, poll, "user") || a.Description != "{user" {
		t.Fatal("lost poll after encoding error")
	}
}
