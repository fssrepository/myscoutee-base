package mapper

import (
	"encoding/json"
	"slices"
	"strings"
	"testing"

	"github.com/fssrepository/myscoutee-base/server/go/domain/chat/document"
	"go.mongodb.org/mongo-driver/v2/bson"
)

func TestMappedMessageRemovesDeletedProfileDetails(t *testing.T) {
	m := document.ChatMessage{ID: "message", Sender: "former name", SenderAvatar: &document.ChatAvatarRecord{ID: "deleted", Initials: "FN"},
		Text: " test ", ReadBy: []document.ChatReadAvatarRecord{{ID: "active", Initials: "ÁK", Gender: "female"}},
		Reactions:   []document.ChatMessageReactionRecord{{UserID: "deleted", UserName: "former name", Emoji: "ok"}},
		ReplyTo:     &document.ChatMessageReplyRecord{ID: "prior", Sender: "friend", Text: " hello "},
		Attachments: []document.ChatMessageAttachmentRecord{{Type: "poll", Description: `{"options":[{"votes":[{"userId":"deleted","name":"former name","imageUrl":"old-image"},{"userId":"active","name":"friend"}]}]}`}}}
	profiles := map[string]bson.M{"active": {"images": bson.A{"avatar"}, "gender": "woman", "name": "Ágnes Kis"}, "deleted": {"profileStatus": "deleted", "images": bson.A{"old-image"}}}
	if ids := ProfileIDs([]document.ChatMessage{m}); !slices.Equal(ids, []string{"deleted", "active", "deleted", "deleted", "active"}) {
		t.Fatal(ids)
	}
	out := Message(&m, "active", profiles, nil)
	raw, err := json.Marshal(out)
	if err != nil || strings.Contains(string(raw), "former name") || strings.Contains(string(raw), "old-image") {
		t.Fatal("deleted profile details retained")
	}
	if out["senderGender"] != "deleted" || out["mine"] != false || out["senderInitials"] != "DU" || out["text"] != "test" || out["replyTo"].(bson.M)["text"] != "hello" {
		t.Fatal(out)
	}
	if out["readBy"].(bson.A)[0].(bson.M)["imageUrl"] != "avatar" || out["reactions"].(bson.A)[0].(bson.M)["userName"] != "Deleted user" {
		t.Fatal(out)
	}
	if !strings.Contains(m.Attachments[0].Description, "former name") {
		t.Error("read changed persisted poll")
	}
	poll := m.Attachments[0]
	CanonicalizePoll(&poll, profiles)
	var data struct {
		Options []struct {
			Votes []struct{ Name, ImageURL, Initials string }
		}
	}
	if err := json.Unmarshal([]byte(poll.Description), &data); err != nil {
		t.Fatal(err)
	}
	votes := data.Options[0].Votes
	if votes[0].Initials != "DU" || votes[0].ImageURL != "" || votes[1].Name != "Ágnes Kis" || votes[1].Initials != "ÁK" || votes[1].ImageURL != "avatar" {
		t.Fatal(votes)
	}
}

func TestDeletedMessageHasNoVisibleContent(t *testing.T) {
	m := document.ChatMessage{ID: "msg", Text: "original", PinnedByUserID: "pin", DeletedAtISO: "2026-01-02T03:04:05Z",
		ReplyTo: &document.ChatMessageReplyRecord{ID: "reply"}, Attachments: []document.ChatMessageAttachmentRecord{{Title: "title"}},
		Reactions: []document.ChatMessageReactionRecord{{Emoji: "!"}}, ReadBy: []document.ChatReadAvatarRecord{{ID: "r"}}}
	got := Message(&m, "viewer", nil, map[string]string{"msg": "replacement"})
	if got["text"] != "" || got["replyTo"] != nil || got["pinnedByUserId"] != "" || Summary(&m) != "Deleted a message" {
		t.Fatal(got)
	}
	for _, key := range []string{"readBy", "reactions", "attachments"} {
		if len(got[key].(bson.A)) != 0 {
			t.Errorf("deleted message includes %s", key)
		}
	}
	m.DeletedAtISO = ""
	if got := Message(&m, "viewer", nil, map[string]string{"msg": "replacement"}); got["text"] != "replacement" || Summary(&m) != "original" {
		t.Fatal(got)
	}
}

func TestChatAttachmentSummaryAndInitials(t *testing.T) {
	for name, want := range map[string]string{"": "CH", "ő": "Ő", "Ágnes": "ÁG", "Éva M Nagy": "ÉN"} {
		if got := MessageInitials(name); got != want {
			t.Errorf("%q: %s", name, got)
		}
	}
	for typ, want := range map[string]string{"image": "Sent an image", "event": "Shared an event", "asset": "Shared an asset", "voice": "Sent a voice clip", "poll": "Created a poll", "link": "Shared a link", "other": "Shared an attachment"} {
		if got := Summary(&document.ChatMessage{Attachments: []document.ChatMessageAttachmentRecord{{Type: typ}}}); got != want {
			t.Errorf("%s: %s", typ, got)
		}
	}
}
