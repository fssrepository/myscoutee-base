package mapper

import (
	"slices"
	"strings"
	"testing"

	"github.com/fssrepository/myscoutee-base/server/go/domain/chat/api"
	"github.com/fssrepository/myscoutee-base/server/go/domain/chat/document"
	"go.mongodb.org/mongo-driver/v2/bson"
)

func TestChatSupportAndInviterVisibility(t *testing.T) {
	viewer := bson.M{"userId": "v"}
	if got := Member(bson.M{"userId": "u", "images": bson.A{"avatar"}}, "pending"); got["imageUrl"] != "avatar" {
		t.Fatal(got)
	}
	c := &api.Chat{OwnerUserID: "v", MemberIDs: []string{"v", "u"}, ChannelType: "supportCase"}
	if supportCase(c)["status"] != "pending" {
		t.Fatal("missing default status")
	}
	c.SupportCase = &document.SupportCaseRecord{Status: "other", Assignee: &document.SupportCaseAssigneeRecord{}}
	if got := supportCase(c); got["assignee"] != nil || got["status"] != "pending" {
		t.Fatal(got)
	}
	for _, inviter := range []string{"v", "u", "absent"} {
		c.InvitedByUserID = inviter
		got := Chat(c, map[string]bson.M{"v": viewer}, viewer, false)
		if (got["invitedByUserId"] == "u") != (inviter == "u") {
			t.Fatal(inviter, got)
		}
	}
}
func TestPollSanitizationAndVoteRemoval(t *testing.T) {
	a := document.ChatMessageAttachmentRecord{Type: "poll", OwnerUserID: "owner", Status: "unavailable", Description: `{"options":[null,{"id":"a","votes":[{},{"userId":"u"},{"userId":"v"}]},{"id":"b","votes":[]}]}`}
	if got := pollOptions(a, func(row map[string]any, _ []any) bool { row["id"] = make(chan int); return true }); got != a.Description {
		t.Fatal(got)
	}
	if ids := ProfileIDs([]document.ChatMessage{{Attachments: []document.ChatMessageAttachmentRecord{a}}}); !slices.Contains(ids, "owner") || !slices.Contains(ids, "u") {
		t.Fatal(ids)
	}
	if got := attachment(a, nil, func(string) bool { return false }); got["status"] != "unavailable" {
		t.Fatal(got)
	}
	got := ApplyPollVote(a, a, "none")
	if got.Description != a.Description {
		t.Fatal(got)
	}
	got = ApplyPollVote(a, document.ChatMessageAttachmentRecord{}, "u")
	if strings.Contains(got.Description, `"userId":"u"`) || !strings.Contains(got.Description, `"userId":"v"`) {
		t.Fatal(got.Description)
	}
	CanonicalizePoll(&got, map[string]bson.M{"v": {"name": "Visible", "initials": "VV"}})
	if !strings.Contains(got.Description, `"initials":"VV"`) {
		t.Fatal(got)
	}
}
func TestHiddenChatMetadataAndSharedReplies(t *testing.T) {
	profiles := map[string]bson.M{"v": {"userId": "v", "blockedUserIds": bson.A{"u"}}, "u": {"userId": "u", "name": "User"}}
	m := &document.ChatMessage{DeletedByUserID: "u", DeletedByName: "User", PinnedByUserID: "u", ReplyTo: &document.ChatMessageReplyRecord{ID: "reply", SenderID: "u", Sender: "User"}}
	for _, members := range [][]string{{"u"}, {"v"}, {"u", "v"}} {
		got := Message(m, "v", profiles, nil, members...)
		if got["deletedByUserId"] != "" || got["deletedByName"] != "" || got["pinnedByUserId"] != "" || (got["replyTo"].(bson.M)["sender"] == "User") != (len(members) == 2) {
			t.Fatal(got)
		}
		if text := NoticeText("left", "u", profiles["v"], profiles, members); (text == "User left") != (len(members) == 2) {
			t.Fatal(text)
		}
	}
	m.ReplyTo.ID = " "
	if got := Message(m, "v", profiles, nil); got["replyTo"] != nil {
		t.Fatal(got)
	}
	if Gender("System") != "system" || Gender("Deleted") != "deleted" || Summary(m) != "" {
		t.Fatal("empty summary or gender")
	}
	m.Attachments = []document.ChatMessageAttachmentRecord{{Type: "other", Title: " Custom "}}
	if Summary(m) != "Custom" {
		t.Fatal(Summary(m))
	}
}

func TestSupportAssigneeAndDeletedNotice(t *testing.T) {
	c := &api.Chat{SupportCase: &document.SupportCaseRecord{Assignee: &document.SupportCaseAssigneeRecord{UserID: " a "}}}
	if got := supportCase(c)["assignee"].(bson.M); got["userId"] != "a" {
		t.Fatal(got)
	}
	if text := NoticeText("left", "u", nil, map[string]bson.M{"u": {"name": "Old", "status": "D"}}, nil); text != "A member left" {
		t.Fatal(text)
	}
}
