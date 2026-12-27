package service

import (
	"slices"
	"testing"

	"github.com/fssrepository/myscoutee-base/server/go/common/redis"
	"github.com/fssrepository/myscoutee-base/server/go/common/util"
	"github.com/fssrepository/myscoutee-base/server/go/domain/chat/api"
	"github.com/fssrepository/myscoutee-base/server/go/domain/chat/document"
	"github.com/fssrepository/myscoutee-base/server/go/domain/chat/dto"
	mt "github.com/fssrepository/myscoutee-base/server/go/internal/mongotest"
	"go.mongodb.org/mongo-driver/v2/bson"
)

func messageChat(t *testing.T, replies ...bson.D) (Chats, *[]bson.Raw) {
	t.Helper()
	c, cmd := chatFixture(t, replies...)
	// A stream outage must not invalidate an acknowledged message write.
	c.Redis = redis.New("127.0.0.1:0")
	if err := c.Redis.Close(); err != nil {
		t.Fatal(err)
	}
	c.Sessions = &SessionRegistry{rooms: map[roomKey]map[string]*Session{}}
	return c, cmd
}
func ownedChat() api.Chat {
	return api.Chat{MongoID: "owner", ChatID: "chat", OwnerUserID: "me", ChannelType: "contact", Unread: new(int32(4))}
}
func messageRow(owner string) document.ChatMessage {
	return document.ChatMessage{MongoID: document.MessageID("chat", "m"), ChatID: "chat", ID: "m", SenderAvatar: &document.ChatAvatarRecord{ID: owner}, Sender: "Ada", Text: "original", SentAtISO: "2026-01-02T03:04:05Z"}
}
func chatAccess() []bson.D {
	return []bson.D{
		chatRows(api.ChatCollection, ownedChat()),
		chatRows("policies", bson.M{"permission": "message", "resourceType": "chat", "required": bson.A{"actorMatchesSubject", "actorCanAccessChat", "noExplicitDeny"}}),
		chatRows("grants"),
	}
}
func TestMessageMutationsRespectOwnershipAndPreserveUnread(t *testing.T) {
	for _, tc := range []struct {
		action, owner string
		deleted       bool
		status        int
	}{
		{"edit", "me", false, 200}, {"delete", "me", false, 200}, {"edit", "peer", false, 403}, {"delete", "peer", false, 403},
		{"edit", "me", true, 400}, {"attachments", "me", true, 400}, {"pin", "peer", false, 200}, {"reaction", "peer", false, 200}, {"attachments", "me", false, 200},
	} {
		t.Run(tc.action+" "+tc.owner, func(t *testing.T) {
			m := messageRow(tc.owner)
			m.Reactions = []document.ChatMessageReactionRecord{{UserID: "me", Emoji: "old"}, {UserID: "peer", Emoji: "keep"}}
			m.ReadBy = []document.ChatReadAvatarRecord{{ID: "reader"}}
			m.ReplyTo = &document.ChatMessageReplyRecord{ID: "first", Text: "quote"}
			if tc.deleted {
				m.DeletedAtISO = m.SentAtISO
			}
			replies := append(chatAccess(), chatRows("messages", m))
			if tc.status == 200 {
				replies = append(replies, mt.Written(1), chatRows("messages", messageRow("peer")), mt.Written(1), chatRows("users", bson.M{"userId": tc.owner}))
			}
			c, commands := messageChat(t, replies...)
			out, status := c.WriteMessage(t.Context(), "chat", "m", tc.action, "", "", dto.MessageRequest{Text: " updated ", Emoji: "new", Pinned: true})
			if status != tc.status {
				t.Fatalf("status %d, commands %d", status, len(*commands))
			}
			if status != 200 {
				if out != nil || len(*commands) != 4 {
					t.Fatal("unauthorized mutation persisted")
				}
				return
			}
			cmd := (*commands)[4].Lookup("updates", "0").Document()
			var saved document.ChatMessage
			if err := bson.Unmarshal(cmd.Lookup("u").Document(), &saved); err != nil || saved.ID != "m" || cmd.Lookup("q", "chatId").StringValue() != "chat" {
				t.Fatal(cmd, err)
			}
			switch tc.action {
			case "edit":
				if saved.Text != "updated" || saved.EditedAtISO == "" {
					t.Fatal(saved)
				}
			case "delete":
				if saved.Text != "" || saved.DeletedByUserID != "me" || saved.ReplyTo != nil || len(saved.ReadBy)+len(saved.Reactions)+len(saved.Attachments) > 0 || saved.DeletedAtISO == "" {
					t.Fatal(saved)
				}
			case "pin":
				if saved.PinnedByUserID != "me" || saved.PinnedAtISO == "" {
					t.Fatal(saved)
				}
			case "reaction":
				if len(saved.Reactions) != 2 || saved.Reactions[0].Emoji != "keep" || saved.Reactions[1].Emoji != "new" {
					t.Fatal(saved.Reactions)
				}
			}
			update := (*commands)[6].Lookup("updates", "0", "u").Document()
			if update.Lookup("$set", "lastSenderId").StringValue() != "peer" || update.Lookup("$inc", "revision").AsInt64() != 1 || update.Lookup("$inc", "unread").Type != 0 || update.Lookup("$set", "unread").Type != 0 {
				t.Fatal(update)
			}
		})
	}
}
func TestStableSendRetryReturnsStoredMessageOnly(t *testing.T) {
	m := messageRow("me")
	m.ID = util.NameUUID("me\nclient")
	m.ClientID = "client"
	duplicate := bson.D{{Key: "ok", Value: 1}, {Key: "writeErrors", Value: bson.A{bson.M{"code": 11000, "errmsg": "duplicate key", "index": 0}}}}
	c, commands := messageChat(t, append(chatAccess(), duplicate, chatRows("messages", m), chatRows("users", bson.M{"userId": "me"}))...)
	out, status := c.WriteMessage(t.Context(), "chat", "", "send", "", "client", dto.MessageRequest{Text: "retry"})
	if status != 200 || out["id"] != m.ID || out["text"] != "original" || out["mine"] != true || len(*commands) != 6 {
		t.Fatal(out, status, len(*commands))
	}
	if (*commands)[3].Lookup("documents", "0", "id").StringValue() != m.ID {
		t.Fatal("non-stable client ID")
	}
}
func TestNewMessageUnreadAndDeletedQuote(t *testing.T) {
	mine := ownedChat()
	peer := api.Chat{MongoID: "p", OwnerUserID: "peer", ChatID: "chat", ChannelType: "contact", Unread: new(int32(2))}
	c, commands := messageChat(t, mt.Written(1), chatRows("messages", bson.M{"_id": "gone"}), mt.Written(1), mt.Written(2), mt.Written(2), chatRows("users", bson.M{"userId": "me"}))
	callSession(t, c.Sessions, "peer", false)
	m := messageRow("me")
	m.ReplyTo = &document.ChatMessageReplyRecord{ID: "gone", Sender: "name", Text: "sensitive"}
	out, status := c.InsertMessage(t.Context(), []api.Chat{mine, peer}, &m, "me", true, "", "")
	if status != 200 || out["mine"] != true || m.ReplyTo.Text != unavailableQuote || m.ReplyTo.Sender != deletedSender {
		t.Fatal(out, status)
	}
	if (*commands)[0].Lookup("documents", "0", "replyTo", "text").StringValue() != "" {
		t.Fatal("published quote before deletion check")
	}
	writes := (*commands)[3].Lookup("updates").Array()
	counters := (*commands)[4].Lookup("updates").Array()
	for i, unread := range []int64{0, 3} {
		if writes.Index(uint(i)).Document().Lookup("u", "$set", "unread").AsInt64() != unread || counters.Index(uint(i)).Document().Lookup("u", "$inc", "activities.chat.contacts").AsInt64() != []int64{-4, 1}[i] {
			t.Fatal(writes, counters)
		}
	}
}
func TestMessageReadTargetAndConcurrentReader(t *testing.T) {
	mine := ownedChat()
	for _, tc := range []struct {
		name     string
		whole    bool
		modified int
		unread   int32
	}{
		{"target", false, 1, 3}, {"already read", false, 0, 4}, {"whole conversation", true, 2, 0},
	} {
		t.Run(tc.name, func(t *testing.T) {
			replies := []bson.D{mt.Written(tc.modified)}
			if tc.modified > 0 {
				replies = append(replies, mt.Value(mine), mt.Written(1))
				if tc.whole {
					replies = append([]bson.D{mt.Written(0)}, replies...)
				} else {
					replies = append(replies, mt.Written(0))
				}
			}
			c, commands := messageChat(t, replies...)
			ignored := messageRow("peer")
			ignored.ID = "ignored"
			ignored.DeletedAtISO = ignored.SentAtISO
			own := messageRow("me")
			own.ID = "own"
			messages := []document.ChatMessage{ignored, own, messageRow("peer")}
			target := "m"
			if tc.whole {
				target = ""
			}
			read, err := c.markRead(t.Context(), Snapshot{Viewer: &mine, Actor: c.Profile}, messages, target, tc.whole)
			if err != nil || len(*commands) != len(replies) {
				t.Fatal(err, len(*commands))
			}
			if tc.modified == 0 {
				if read != nil {
					t.Fatal(read)
				}
				return
			}
			if read["unread"] != tc.unread || !slices.Equal(read["messageIds"].([]string), []string{"m"}) {
				t.Fatal(read)
			}
			if !tc.whole {
				if len(messages[2].ReadBy) != 1 || (*commands)[3].Lookup("updates", "0", "q", "payload.messageId", "$in", "0").StringValue() != "m" {
					t.Fatal("targeted read changed other messages")
				}
			}
		})
	}
}
func TestMessagePageSeeksTargetAndBatchesProfiles(t *testing.T) {
	item := messageRow("peer")
	other := item
	other.ID = "other"
	count := func(n int) bson.D { return chatRows("counts", bson.M{"n": n}) }
	c, commands := messageChat(t, chatRows(api.ChatCollection, ownedChat()), chatRows("messages", item), count(3), count(7), chatRows("messages", item, other), chatRows("users", bson.M{"userId": "peer"}), count(2))
	out, status := c.Messages(t.Context(), "chat", "", "m", 2, false)
	if status != 200 || out["total"] != int64(7) || out["nextCursor"] != "4" || out["notificationUnread"] != int64(2) || len(out["items"].([]bson.M)) != 2 || len(*commands) != 7 {
		t.Fatal(out, status, len(*commands))
	}
	if (*commands)[4].Lookup("skip").AsInt64() != 2 || (*commands)[5].Lookup("filter", "userId", "$in").Array().Index(0).StringValue() != "peer" {
		t.Fatal("target page or profile filter")
	}
}
