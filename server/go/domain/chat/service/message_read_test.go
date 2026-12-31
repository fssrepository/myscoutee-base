package service

import (
	"testing"

	"github.com/fssrepository/myscoutee-base/server/go/domain/chat/api"
	"github.com/fssrepository/myscoutee-base/server/go/domain/chat/document"
	mt "github.com/fssrepository/myscoutee-base/server/go/internal/mongotest"
	"go.mongodb.org/mongo-driver/v2/bson"
)

func TestMessagePageReadsAndCountsTheDeliveryAccount(t *testing.T) {
	// Outbox.enqueue delivers both to the account, while the read event identifies the room member.
	for _, tc := range []struct{ name, viewer string }{
		{"workspace", "profile"}, {"private", "me"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			room := ownedChat()
			var replies []bson.D
			if tc.viewer == "profile" {
				room.ChannelType = "mainEvent"
				room.OwnerUserID = "profile"
				replies = []bson.D{chatRows(api.ChatCollection)}
			} else {
				replies = []bson.D{chatRows(api.ChatCollection, room), chatRows("users", bson.M{"userId": "me"})}
			}
			first := len(replies)
			count := chatRows("counts", bson.M{"n": 1})
			replies = append(replies, chatRows(api.ChatCollection, room), count, chatRows("messages", messageRow("peer")),
				mt.Written(0), mt.Written(1), mt.Value(room), mt.Written(1))
			if tc.viewer == "profile" {
				replies = append(replies, chatRows("users"))
			}
			replies = append(replies, chatRows("users", bson.M{"userId": "peer"}), count)
			c, commands := messageChat(t, replies...)
			c.Profile = bson.M{"userId": "profile", "accountUserId": "me"}
			page, status := c.Messages(t.Context(), "chat", "", "", 20, true)
			if status != 200 || len(*commands) != len(replies) || page["read"] == nil || page["read"].(bson.M)["userId"] != tc.viewer {
				t.Fatal(status, page, len(*commands))
			}
			marked := (*commands)[first+3].Lookup("updates", "0", "q", "recipientUserId").StringValue()
			counted := (*commands)[len(replies)-1].Lookup("pipeline", "0", "$match", "recipientUserId").StringValue()
			if marked != "me" || counted != "me" {
				t.Errorf("viewer %q marked %q counted %q", tc.viewer, marked, counted)
			}
		})
	}
}

func TestMessagePageStopsAtFailedOperation(t *testing.T) {
	room := ownedChat()
	item := messageRow("peer")
	count := chatRows("counts", bson.M{"n": 1})
	for _, tc := range []struct {
		name, target string
		replies      []bson.D
		steps        []string
	}{
		{"target", "m", []bson.D{
			chatRows(api.ChatCollection, room), chatRows("messages", item), count, count, chatRows("messages", item),
			mt.Written(1), mt.Value(room), mt.Written(1), mt.Written(0), chatRows("users"), count,
		}, []string{"room", "target", "boundary", "total", "page", "read", "debit", "counters", "inbox", "profiles", "unread"}},
		{"whole", "", []bson.D{
			chatRows(api.ChatCollection, room), count, chatRows("messages", item),
			mt.Written(0), mt.Written(1), mt.Value(room), mt.Written(1), chatRows("users"), count,
		}, []string{"room", "total", "page", "inbox", "read", "debit", "counters", "profiles", "unread"}},
	} {
		for i, step := range tc.steps {
			t.Run(tc.name+"/"+step, func(t *testing.T) {
				c, cmd := messageChat(t, append(tc.replies[:i:i], mt.Failure())...)
				out, status := c.Messages(t.Context(), "chat", "", tc.target, 2, true)
				if status != 503 || out != nil || len(*cmd) != i+1 {
					t.Fatal(out, status, len(*cmd))
				}
			})
		}
	}
}

func TestMessageTargetAndOffsetBoundaries(t *testing.T) {
	room := ownedChat()
	item := messageRow("peer")
	count := func(n int) bson.D { return chatRows("counts", bson.M{"n": n}) }
	active := chatRows(api.ChatCollection, room)
	room.ArchivedAtISO = "2026-01-01T00:00:00Z"
	for _, tc := range []struct {
		name    string
		replies []bson.D
	}{
		{"no target", []bson.D{active, chatRows("messages")}},
		{"after departure", []bson.D{chatRows(api.ChatCollection), chatRows(api.ChatCollection, room), chatRows("messages", item)}},
	} {
		t.Run(tc.name, func(t *testing.T) {
			c, cmd := messageChat(t, tc.replies...)
			if page, status := c.Messages(t.Context(), "chat", "", "m", 1, true); status != 404 || page != nil || len(*cmd) != len(tc.replies) {
				t.Fatal(status, page, len(*cmd))
			}
		})
	}
	c, cmd := messageChat(t, active, chatRows("messages", item), count(1), count(3))
	page, status := c.Messages(t.Context(), "chat", "1", "m", 1, true)
	if status != 200 || len(*cmd) != 4 || page["read"] != nil || page["nextCursor"] != nil || len(page["items"].(bson.A)) != 0 {
		t.Fatal(status, page)
	}
	c, cmd = messageChat(t, active, count(1), chatRows("messages"), count(3))
	page, status = c.Messages(t.Context(), "chat", "-1", "", 1, false)
	if status != 200 || len(*cmd) != 4 || page["nextCursor"] != nil || len(page["items"].([]bson.M)) != 0 {
		t.Fatal(status, page)
	}
}

func TestReadSkipsMissingDeletedAndPreviouslyReadMessages(t *testing.T) {
	room := ownedChat()
	messages := []document.ChatMessage{
		{ID: " "}, {ID: "gone", DeletedAtISO: "deleted"}, {ID: "seen", ReadBy: []document.ChatReadAvatarRecord{{ID: " me "}}},
		messageRow("me"),
	}
	for _, tc := range []struct {
		name     string
		prior    int32
		messages []document.ChatMessage
		replies  []bson.D
		cleared  bool
	}{
		{"nothing to mark", 0, messages, []bson.D{mt.Written(0)}, false},
		{"concurrent reader", 0, []document.ChatMessage{messageRow("peer")}, []bson.D{mt.Written(0), mt.Written(0)}, false},
		{"older unread messages", 4, messages, []bson.D{mt.Written(0), mt.Written(4), mt.Value(room), mt.Written(1)}, true},
		{"no remaining count", 4, messages, []bson.D{mt.Written(0), mt.Written(0), mt.Value(nil)}, true},
	} {
		t.Run(tc.name, func(t *testing.T) {
			c, cmd := messageChat(t, tc.replies...)
			copy := room
			copy.Unread = &tc.prior
			read, err := c.markRead(t.Context(), Snapshot{Viewer: &copy, Actor: c.Profile}, tc.messages, "", true)
			if err != nil || len(*cmd) != len(tc.replies) || (read != nil) != tc.cleared {
				t.Fatal(read, err, len(*cmd))
			}
			if read != nil && (read["unread"] != int32(0) || len(read["messageIds"].([]string)) != 0) {
				t.Fatal(read)
			}
		})
	}
	c, cmd := messageChat(t)
	if n, err := c.reduceUnread(t.Context(), &room, "peer", 1, true); n != 0 || err != nil {
		t.Fatal(n, err)
	}
	if n, err := c.reduceUnread(t.Context(), &room, "me", 0, false); n != 4 || err != nil {
		t.Fatal(n, err)
	}
	if err := c.AdjustCounters(t.Context(), &api.Chat{}, 1); err != nil || len(*cmd) != 0 {
		t.Fatal(err, len(*cmd))
	}
}

func TestArchiveDoesNotInventMissingVersionsOrNoticeSubjects(t *testing.T) {
	const cutoff = "2026-01-02T03:04:05Z"
	for _, tc := range []struct{ name, at, edit, deleted, want string }{
		{"no version", cutoff, "2026-01-03T00:00:00Z", "", unavailableQuote},
		{"invalid cutoff", "unknown", cutoff, "", unavailableQuote},
		{"invalid edit", cutoff, "unknown", "", unavailableQuote},
		{"deleted", cutoff, "2026-01-03T00:00:00Z", cutoff, "deleted"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			m := document.ChatMessage{Text: "deleted", DeletedAtISO: tc.deleted, EditedAtISO: tc.edit, PreviousText: []document.ChatMessageText{{Text: "old", EditedAtISO: "unknown"}}}
			selectArchivedText(&m, tc.at)
			if m.Text != tc.want {
				t.Fatal(m)
			}
		})
	}
	c := Chats{Presentation: Presentation{ArchivedNotice: func(string) string { t.Fatal("unexpected anonymization"); return "" }}}
	for _, reply := range []document.ChatMessageReplyRecord{
		{Sender: "System", SubjectUserID: "peer"}, {Sender: "System", SenderID: "peer"}, {Sender: "Ada"},
	} {
		c.anonymizeOldNotice(&document.ChatMessage{ReplyTo: &reply})
		c.anonymizeOldNotice(&document.ChatMessage{SenderAvatar: &document.ChatAvatarRecord{Gender: "system"}, Sender: "Ada"})
	}
}

func TestArchivePreviewRequiresMatchingNewestMessage(t *testing.T) {
	room := ownedChat()
	room.LastMessage = "outdated"
	for _, tc := range []struct {
		name  string
		first bson.D
		fail  bool
	}{
		{"missing", chatRows("messages"), false}, {"newer", chatRows("messages", messageRow("peer")), false}, {"unavailable", mt.Failure(), true},
	} {
		t.Run(tc.name, func(t *testing.T) {
			c, cmd := messageChat(t, tc.first, mt.Value(nil))
			err := c.ArchiveMember(t.Context(), &room, "2026-02-01T10:00:00Z")
			if (err != nil) != tc.fail {
				t.Fatal(err)
			}
			if tc.fail {
				if len(*cmd) != 1 {
					t.Fatal(len(*cmd))
				}
				return
			}
			if len(*cmd) != 2 || (*cmd)[1].Lookup("update", "$set", "lastMessageId").Type != 0 {
				t.Fatal(*cmd)
			}
		})
	}
}
