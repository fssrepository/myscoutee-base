package dto

import (
	"testing"

	"github.com/fssrepository/myscoutee-base/server/go/domain/chat/api"
	"github.com/fssrepository/myscoutee-base/server/go/domain/chat/document"
)

func TestDirectoryEntryCopiesMembersAndSupport(t *testing.T) {
	c := api.Chat{ChatID: "room", MemberIDs: []string{"one"}}
	if DirectoryEntry(c).SupportCase != nil {
		t.Fatal("unexpected support")
	}
	c.SupportCase = &document.SupportCaseRecord{Status: "open"}
	got := DirectoryEntry(c)
	c.MemberIDs[0] = "changed"
	c.SupportCase.Status = "closed"
	if got.MemberIDs[0] != "one" || got.ChatID != "room" || got.SupportCase.Status != "open" {
		t.Fatal(got)
	}
}
func TestMessageNormalization(t *testing.T) {
	r := MessageRequest{Text: " hello ", Emoji: " x ", ReplyTo: &document.ChatMessageReplyRecord{ID: " "}, Attachments: []document.ChatMessageAttachmentRecord{
		{URL: "url"}, {Type: "image"},
		{Type: " file ", Title: " title ", SizeBytes: new(int64(-2))},
		{Type: "image", URL: " url ", ID: " id ", Status: " unavailable ", SizeBytes: new(int64(8))},
		{Type: "image", PreviewURL: " preview "},
	}}
	r.Normalize()
	if r.Text != "hello" || r.Emoji != "x" || r.ReplyTo != nil || len(r.Attachments) != 3 {
		t.Fatal(r)
	}
	a, b, c := r.Attachments[0], r.Attachments[1], r.Attachments[2]
	if a.ID == "" || a.Status != "available" || *a.SizeBytes != 0 || b.ID != "id" || b.Status != "unavailable" || *b.SizeBytes != 8 || c.PreviewURL != "preview" {
		t.Fatal(a, b, c)
	}
	r.Normalize()
	r.ReplyTo = &document.ChatMessageReplyRecord{ID: " id ", Sender: " sender ", Text: " text "}
	r.Normalize()
	if r.ReplyTo.ID != "id" || r.ReplyTo.Sender != "sender" || r.ReplyTo.Text != "text" || r.Attachments[0].ID != a.ID {
		t.Fatal(r)
	}
}
