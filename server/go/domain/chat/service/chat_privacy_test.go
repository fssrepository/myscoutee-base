package service

import (
	"encoding/json"
	"slices"
	"testing"

	"github.com/fssrepository/myscoutee-base/server/go/domain/chat/document"
)

func TestScrubSentMessageAndPreserveDeletionTime(t *testing.T) {
	m := document.ChatMessage{
		ID: "message", Sender: "Alice", Text: "private",
		SenderAvatar:   &document.ChatAvatarRecord{ID: "alice", Initials: "AL", Gender: "female"},
		Attachments:    []document.ChatMessageAttachmentRecord{{Type: "image", URL: "photo"}},
		ReadBy:         []document.ChatReadAvatarRecord{{ID: "bob"}},
		Reactions:      []document.ChatMessageReactionRecord{{UserID: "bob"}},
		PinnedByUserID: "bob", PinnedAtISO: "earlier", EditedAtISO: "earlier",
	}
	if !scrubMessage(&m, "alice", "first") {
		t.Fatal("sent message was left unchanged")
	}
	if m.ID != "message" || m.Sender != "Deleted user" || m.SenderAvatar.Initials != "DU" || m.SenderAvatar.Gender != "deleted" || m.Text != "" {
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
