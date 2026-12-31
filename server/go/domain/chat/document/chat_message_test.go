package document

import (
	"slices"
	"strings"
	"testing"
)

func TestMessageSearchFieldsRebuild(t *testing.T) {
	if got := MessageID(" room ", " "); !strings.HasPrefix(got, "chat-message:room:") || got == MessageID("room", "") {
		t.Fatal(got)
	}
	if MessageID(" room ", " msg ") != "chat-message:room:msg" || AttachmentKey(" ", "id") != "" || AttachmentKey("image", " ") != "" {
		t.Fatal("invalid message key")
	}
	msg := ChatMessage{SenderAvatar: &ChatAvatarRecord{ID: "owner"}, ReadBy: []ChatReadAvatarRecord{{ID: "reader"}}, Reactions: []ChatMessageReactionRecord{{UserID: "other"}}, Attachments: []ChatMessageAttachmentRecord{
		{Type: "photo", EntityID: "file"}, {Type: "poll", Description: "{"}, {Type: " Poll ", EntityID: " vote ", Description: `{"options":[{"votes":[{},{"userId":"voter"},{"userId":"voter"}]}]}`},
	}}
	msg.RefreshMessageSearchFields()
	if !slices.Equal(msg.MessageAttachmentKeys, []string{"photo:file", "poll:vote"}) || !slices.Equal(msg.PollVoterUserIDs, []string{"voter"}) || !slices.Equal(msg.MessageSenderUserIDs, []string{"owner"}) || !slices.Equal(msg.MessageReadByUserIDs, []string{"reader"}) || !slices.Equal(msg.MessageReactionUserIDs, []string{"other"}) {
		t.Fatal("incorrect search fields")
	}
	msg.SenderAvatar = nil
	msg.Attachments = nil
	msg.RefreshMessageSearchFields()
	if len(msg.PollVoterUserIDs)+len(msg.MessageAttachmentKeys)+len(msg.MessageSenderUserIDs) != 0 {
		t.Fatal("stale search fields")
	}
}
