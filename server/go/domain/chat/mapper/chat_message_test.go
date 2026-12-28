package mapper

import (
	"encoding/json"
	"slices"
	"strings"
	"testing"

	"github.com/fssrepository/myscoutee-base/server/go/domain/chat/api"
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

func TestPersonalBlockPreservesMessageWithoutProfile(t *testing.T) {
	profiles := map[string]bson.M{
		"a": {"userId": "a", "blockedUserIds": bson.A{"b"}, "images": bson.A{"photo"}},
		"b": {"userId": "b"}, "c": {"userId": "c"},
	}
	m := document.ChatMessage{Sender: "Alice", SenderAvatar: &document.ChatAvatarRecord{ID: "a", Initials: "A"}, Text: "hello",
		ReadBy: []document.ChatReadAvatarRecord{{ID: "a"}}, Reactions: []document.ChatMessageReactionRecord{{UserID: "a", UserName: "Alice"}}}
	m.Attachments = []document.ChatMessageAttachmentRecord{{ID: "poll:a:1", Type: "poll"}}
	m.ReplyTo = &document.ChatMessageReplyRecord{ID: "prior", SenderID: "a", Sender: "Alice", Text: "quote"}
	got := Message(&m, "b", profiles, nil)
	if quote := got["replyTo"].(bson.M); quote["text"] != "quote" || quote["sender"] != "" {
		t.Fatal(quote)
	}
	if len(got["attachments"].(bson.A)) != 0 || got["text"] != "hello" || got["senderHidden"] != true || got["senderName"] != "" || got["senderId"] != "" || got["senderImageUrl"] != "" || len(got["readBy"].(bson.A)) != 0 || len(got["reactions"].(bson.A)) != 0 {
		t.Fatal(got)
	}
	active := Message(&m, "b", profiles, nil, "a", "b", "c")
	if active["senderName"] != "Alice" || active["senderImageUrl"] != "photo" || active["senderId"] != "" || active["replyTo"].(bson.M)["sender"] != "Alice" {
		t.Fatal(active)
	}
	if left := Message(&m, "b", profiles, nil, "b", "c"); left["senderHidden"] != true {
		t.Fatal(left)
	}
	if other := Message(&m, "c", profiles, nil); other["senderName"] != "Alice" || other["senderImageUrl"] != "photo" {
		t.Fatal(other)
	}
}

func TestPersonalBlockPollKeepsHiddenVotesOnUpdate(t *testing.T) {
	profiles := map[string]bson.M{"a": {"userId": "a", "blockedUserIds": bson.A{"b"}}, "b": {"userId": "b"}, "c": {"userId": "c"}}
	poll := document.ChatMessageAttachmentRecord{ID: "poll", Type: "poll", Description: `{"options":[{"id":"yes","votes":[{"userId":"a","name":"Alice","imageUrl":"private.png"},{"userId":"c"}]},{"id":"no","votes":[{"userId":"b"}]}]}`}
	asset := document.ChatMessageAttachmentRecord{ID: "asset", Type: "asset", OwnerUserID: "a", Title: "private", URL: "private.png"}
	m := document.ChatMessage{Attachments: []document.ChatMessageAttachmentRecord{poll, asset}}
	view := Message(&m, "b", profiles, nil)["attachments"].(bson.A)
	raw, _ := json.Marshal(view)
	if strings.Contains(string(raw), "private") || strings.Contains(string(raw), "Alice") || len(view) != 1 {
		t.Fatal(string(raw))
	}
	submitted := poll
	submitted.Description = `{"options":[{"id":"yes","votes":[{"userId":"b"}]},{"id":"no","votes":[]}]}`
	m.Attachments[0] = ApplyPollVote(poll, submitted, "b")
	readers := ProfileIDs([]document.ChatMessage{{Attachments: m.Attachments[:1]}})
	if !slices.Equal(readers, []string{"a", "c", "b"}) {
		t.Fatal(readers)
	}
	other := Message(&m, "c", profiles, nil)["attachments"].(bson.A)
	if !strings.Contains(other[0].(bson.M)["description"].(string), "Alice") || other[1].(bson.M)["url"] != "private.png" {
		t.Fatal(other)
	}
}

func TestMemberNoticeUsesTheSameVisibilityForTextPreviewAndReply(t *testing.T) {
	profiles := map[string]bson.M{
		"a": {"userId": "a", "name": "Alex", "blockedUserIds": bson.A{"b"}},
		"b": {"userId": "b", "name": "Bea"},
		"c": {"userId": "c", "name": "Chris"},
	}
	msg := document.ChatMessage{ID: "joined", Sender: "System", SubjectUserID: "a", Text: "joined the event."}
	quote := document.ChatMessage{ID: "response", Text: "Welcome", ReplyTo: &document.ChatMessageReplyRecord{ID: msg.ID, SubjectUserID: msg.SubjectUserID, Sender: msg.Sender, Text: msg.Text}}
	if !slices.Contains(ProfileIDs([]document.ChatMessage{msg}), "a") || !slices.Contains(ProfileIDs([]document.ChatMessage{quote}), "a") {
		t.Fatal("missing notice subject")
	}
	for _, tc := range []struct {
		viewer  string
		members []string
		want    string
	}{
		{"b", []string{"a", "b", "c"}, "Alex joined the event."},
		{"b", []string{"b", "c"}, "A member joined the event."},
		{"b", []string{"a", "c"}, "A member joined the event."},
		{"c", []string{"b", "c"}, "Alex joined the event."},
	} {
		body := Message(&msg, tc.viewer, profiles, nil, tc.members...)
		reply := Message(&quote, tc.viewer, profiles, nil, tc.members...)["replyTo"].(bson.M)
		preview := Chat(&api.Chat{MemberIDs: tc.members, LastMessage: msg.Text, LastSubjectUserID: "a"}, profiles, profiles[tc.viewer], true)
		if body["text"] != tc.want || reply["text"] != tc.want || preview["lastMessage"] != tc.want {
			t.Fatal(tc, body, reply, preview)
		}
	}
}

func TestChatInviterBelongsToTheViewingMember(t *testing.T) {
	room := &api.Chat{ChatID: "room", ChannelType: "contact", ContactGroup: true, OwnerUserID: "d",
		CreatedBy: "a", InvitedByUserID: "c", MemberIDs: []string{"a", "c", "d"}}
	users := map[string]bson.M{"a": {"userId": "a"}, "c": {"userId": "c"}, "d": {"userId": "d"}}
	if got := Chat(room, users, users["d"], true); got["invitedByUserId"] != "c" || got["createdBy"] != nil {
		t.Fatal(got)
	}
	room.ContactGroup, room.ChannelType = false, "mainEvent"
	if got := Chat(room, users, users["d"], true); got["invitedByUserId"] != "c" || got["contactGroup"] != nil {
		t.Fatal(got)
	}
	if got := Chat(room, users, users["a"], true); got["invitedByUserId"] != nil {
		t.Fatal(got)
	}
	users["d"]["blockedUserIds"] = bson.A{"c"}
	if got := Chat(room, users, users["d"], true); got["invitedByUserId"] != nil {
		t.Fatal(got)
	}
}
