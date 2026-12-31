package service

import (
	"math"
	"slices"
	"testing"

	"github.com/fssrepository/myscoutee-base/server/go/domain/chat/api"
	"github.com/fssrepository/myscoutee-base/server/go/domain/chat/document"
	"github.com/fssrepository/myscoutee-base/server/go/domain/chat/dto"
	"github.com/fssrepository/myscoutee-base/server/go/domain/chat/mapper"
	mt "github.com/fssrepository/myscoutee-base/server/go/internal/mongotest"
	"go.mongodb.org/mongo-driver/v2/bson"
)

func TestQuoteRedactedDuringSend(t *testing.T) {
	source := messageRow("peer")
	c, commands := messageChat(t, mt.Written(1), mt.Rows("messages", source), mt.Written(0), mt.Rows("users", bson.M{"userId": "me"}))
	m := messageRow("me")
	m.ID = "answer"
	m.ReplyTo = &document.ChatMessageReplyRecord{ID: source.ID, Text: "original"}
	result, status := c.InsertMessage(t.Context(), nil, &m, "me", true, "", "")
	if status != 200 || result["replyTo"].(bson.M)["text"] != unavailableQuote || len(*commands) != 4 {
		t.Fatal(status, result)
	}
	if m.ReplyTo.SenderID != "" || m.ReplyTo.SubjectUserID != "" || m.ReplyTo.Sender != deletedSender {
		t.Fatalf("redacted quote retained identity: %+v", m.ReplyTo)
	}
}

func TestUnreadLimitDoesNotWrapOrCreditCounters(t *testing.T) {
	c, cmd := messageChat(t, mt.Written(1), mt.Written(1))
	room := ownedChat()
	room.Unread = new(int32(math.MaxInt32))
	msg := messageRow("peer")
	if err := c.applyNewMessage(t.Context(), []api.Chat{room}, &msg, "peer"); err != nil {
		t.Fatal(err)
	}
	unread := (*cmd)[0].Lookup("updates", "0", "u", "$set", "unread").AsInt64()
	if unread != math.MaxInt32 || len(*cmd) != 1 {
		t.Fatalf("unread %d, writes %d", unread, len(*cmd))
	}
}

func TestMessageDeleteStorageFailures(t *testing.T) {
	replies := append(chatAccess(), mt.Rows("messages", messageRow("me")), mt.Written(1), mt.Rows("messages", messageRow("peer")), mt.Written(1), mt.Written(1), mt.Written(1), mt.Rows("users"))
	for i, stage := range []string{"access", "policy", "grants", "message", "replace", "latest", "preview", "quotes", "archives", "profiles"} {
		t.Run(stage, func(t *testing.T) {
			c, commands := messageChat(t, append(slices.Clone(replies[:i]), mt.Failure())...)
			out, status := c.WriteMessage(t.Context(), "chat", "m", "delete", "me", "", dto.MessageRequest{})
			if status != 503 || out != nil || len(*commands) != i+1 {
				t.Fatal(status, len(*commands))
			}
		})
	}
}

func TestDirectMessageChecksPeerAndRepairsMissingCopy(t *testing.T) {
	room := ownedChat()
	room.MemberIDs = []string{"me", "peer"}
	users := mt.Rows("users", bson.M{"userId": "me"}, bson.M{"userId": "peer"})
	access := append([]bson.D{mt.Rows(api.ChatCollection, room), users}, chatAccess()[1:]...)
	permission := mt.Rows(document.ChatAccessCollection, bson.M{"status": "approved"})
	count := mt.Rows(document.ChatMessageCollection, bson.M{"n": int64(3)})
	for _, tc := range []struct {
		name   string
		status int
		extra  []bson.D
	}{
		{"lookup error", 503, []bson.D{mt.Failure()}},
		{"approval required", 403, []bson.D{mt.Rows(document.ChatAccessCollection)}},
		{"message count failed", 503, []bson.D{permission, mt.Failure()}},
		{"copy unavailable", 503, []bson.D{permission, count, mt.Failure()}},
		{"send", 200, []bson.D{permission, count, mt.Written(1), mt.Written(1), mt.Written(2), mt.Written(2), users}},
	} {
		t.Run(tc.name, func(t *testing.T) {
			c, cmd := messageChat(t, append(slices.Clone(access), tc.extra...)...)
			callSession(t, c.Sessions, "peer", false)
			out, status := c.WriteMessage(t.Context(), "chat", "", "send", "me", "", dto.MessageRequest{Text: "test"})
			if status != tc.status || len(*cmd) != len(access)+len(tc.extra) {
				t.Fatal(status, len(*cmd))
			}
			if status == 200 {
				copy := (*cmd)[6].Lookup("updates", "0", "u", "$setOnInsert").Document()
				if copy.Lookup("ownerUserId").StringValue() != "peer" || copy.Lookup("unread").AsInt64() != 3 || out["text"] != "test" || out["id"] == "" {
					t.Fatal(copy, out)
				}
			}
		})
	}
}

func TestMessageWriteStopsOnFailure(t *testing.T) {
	duplicate := bson.D{{Key: "ok", Value: 0}, {Key: "code", Value: 11000}, {Key: "errmsg", Value: "duplicate key"}}
	noSender := messageRow("")
	noSender.SenderAvatar = nil
	for _, tc := range []struct {
		name, action, subject, client string
		want                          int
		extra                         []bson.D
	}{
		{"wrong subject", "send", "other", "", 403, nil},
		{"missing message", "edit", "", "", 404, []bson.D{mt.Rows("messages")}},
		{"system edit", "edit", "", "", 403, []bson.D{mt.Rows("messages", noSender)}},
		{"insert failed", "send", "", "", 503, []bson.D{mt.Failure()}},
		{"stable insert failed", "send", "", "stable", 503, []bson.D{mt.Failure()}},
		{"replay unavailable", "send", "", "stable", 503, []bson.D{duplicate, mt.Failure()}},
		{"replay missing", "send", "", "stable", 503, []bson.D{duplicate, mt.Rows("messages")}},
		{"replay profile unavailable", "send", "", "stable", 503, []bson.D{duplicate, mt.Rows("messages", messageRow("me")), mt.Failure()}},
		{"summary failed", "send", "", "", 503, []bson.D{mt.Written(1), mt.Failure()}},
		{"counters failed", "send", "", "", 503, []bson.D{mt.Written(1), mt.Written(1), mt.Failure()}},
	} {
		t.Run(tc.name, func(t *testing.T) {
			c, cmd := messageChat(t, append(chatAccess(), tc.extra...)...)
			out, status := c.WriteMessage(t.Context(), "chat", "m", tc.action, tc.subject, tc.client, dto.MessageRequest{Text: "test"})
			if status != tc.want || out != nil || len(*cmd) != 3+len(tc.extra) {
				t.Fatal(status, len(*cmd))
			}
		})
	}
}

func TestChatPollOnlyChangesActorVote(t *testing.T) {
	poll := document.ChatMessageAttachmentRecord{ID: "vote", Type: "poll", Title: "Vote", Description: `{"options":[{"id":"yes","votes":[{"userId":"peer"}]}]}`}
	attachment := document.ChatMessageAttachmentRecord{ID: "other", Type: "image", URL: "photo"}
	second := poll
	second.ID = "other-poll"
	m := messageRow("peer")
	m.Attachments = []document.ChatMessageAttachmentRecord{attachment, second, poll}
	poll.Description = `{"options":[{"id":"yes","votes":[{"userId":"me"}]}]}`
	users := mt.Rows("users", bson.M{"userId": "me", "name": "Member"}, bson.M{"userId": "peer"})
	for _, fail := range []bool{false, true} {
		replies := append(chatAccess(), users, mt.Rows("messages", m), mt.Written(1), mt.Rows("messages"), users)
		if fail {
			replies = append(chatAccess(), mt.Failure())
		}
		c, cmd := messageChat(t, replies...)
		_, status := c.WriteMessage(t.Context(), "chat", "m", "attachments", "", "", dto.MessageRequest{Attachments: []document.ChatMessageAttachmentRecord{attachment, poll}})
		if fail {
			if status != 503 || len(*cmd) != 4 {
				t.Fatal(status, len(*cmd))
			}
			continue
		}
		if status != 200 || len(*cmd) != len(replies) {
			t.Fatal(status, len(*cmd))
		}
		var stored document.ChatMessage
		if err := bson.Unmarshal((*cmd)[5].Lookup("updates", "0", "u").Document(), &stored); err != nil {
			t.Fatal(err)
		}
		if len(stored.Attachments) != 3 || stored.Attachments[0].URL != "photo" || stored.Attachments[1].Description != second.Description {
			t.Fatal(stored.Attachments)
		}
		ids := mapper.ProfileIDs([]document.ChatMessage{{Attachments: stored.Attachments[2:]}})
		if !slices.Equal(ids, []string{"peer", "me"}) {
			t.Fatal(ids)
		}
	}
}

func TestQuoteSourceAndConditionalWrite(t *testing.T) {
	source := mt.Rows("messages", bson.M{"subjectUserId": "subject", "text": "joined"})
	for _, tc := range []struct {
		name    string
		want    int
		replies []bson.D
	}{
		{"missing", 200, []bson.D{mt.Rows("messages"), mt.Written(1), mt.Rows("users")}},
		{"system", 200, []bson.D{source, mt.Written(1), mt.Rows("users")}},
		{"read failed", 503, []bson.D{mt.Failure()}},
		{"write failed", 503, []bson.D{source, mt.Failure()}},
	} {
		t.Run(tc.name, func(t *testing.T) {
			c, cmd := messageChat(t, append([]bson.D{mt.Written(1)}, tc.replies...)...)
			m := messageRow("me")
			m.ReplyTo = &document.ChatMessageReplyRecord{ID: "source", Sender: "client", Text: "wrong"}
			_, status := c.InsertMessage(t.Context(), nil, &m, "me", true, "", "")
			if status != tc.want || len(*cmd) != 1+len(tc.replies) {
				t.Fatal(status, len(*cmd))
			}
			if tc.name == "system" && (m.ReplyTo.SubjectUserID != "subject" || m.ReplyTo.Text != "joined" || m.ReplyTo.Sender != "System") {
				t.Fatal(m.ReplyTo)
			}
			if tc.name == "missing" && m.ReplyTo.Text != unavailableQuote {
				t.Fatal(m.ReplyTo)
			}
		})
	}
}
