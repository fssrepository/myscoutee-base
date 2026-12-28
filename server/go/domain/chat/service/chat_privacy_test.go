package service

import (
	"context"
	"encoding/json"
	"slices"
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
}

func (s *purgeStore) Delete(_ context.Context, key string) error {
	s.deleted = append(s.deleted, key)
	return nil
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
