package service

import (
	"slices"
	"testing"

	"github.com/fssrepository/myscoutee-base/server/go/common/redis"
	"github.com/fssrepository/myscoutee-base/server/go/common/util"
	accounts "github.com/fssrepository/myscoutee-base/server/go/domain/accounts/api"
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
			if tc.action == "delete" {
				m.PreviousText = []document.ChatMessageText{{Text: "old private text"}}
			}
			m.ReplyTo = &document.ChatMessageReplyRecord{ID: "first", Text: "quote"}
			if tc.deleted {
				m.DeletedAtISO = m.SentAtISO
			}
			replies := append(chatAccess(), chatRows("messages", m))
			if tc.status == 200 {
				replies = append(replies, mt.Written(1), chatRows("messages", messageRow("peer")), mt.Written(1))
				if tc.action == "delete" {
					replies = append(replies, mt.Written(1), mt.Written(1))
				}
				replies = append(replies, chatRows("users", bson.M{"userId": tc.owner}))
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
				if saved.Text != "updated" || saved.EditedAtISO == "" || len(saved.PreviousText) != 1 || saved.PreviousText[0].Text != "original" {
					t.Fatal(saved)
				}
			case "delete":
				quote := (*commands)[7].Lookup("updates", "0").Document()
				preview := (*commands)[8].Lookup("updates", "0").Document()
				if quote.Lookup("q", "replyTo.id", "$in", "0").StringValue() != "m" ||
					quote.Lookup("u", "$set", "replyTo.text").StringValue() != unavailableQuote ||
					preview.Lookup("q", "lastMessageId").StringValue() != "m" ||
					preview.Lookup("q", "archivedAtIso", "$ne").Type != bson.TypeNull ||
					preview.Lookup("u", "$set", "lastMessage").StringValue() != unavailableQuote {
					t.Fatal(quote, preview)
				}
				if saved.Text != "" || len(saved.PreviousText) != 0 || saved.DeletedByUserID != "me" || saved.ReplyTo != nil || len(saved.ReadBy)+len(saved.Reactions)+len(saved.Attachments) > 0 || saved.DeletedAtISO == "" {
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
			if (*commands)[6].Lookup("updates", "0", "q", "archivedAtIso").Type != bson.TypeNull {
				t.Fatal("message mutation would overwrite the archived preview")
			}
			update := (*commands)[6].Lookup("updates", "0", "u").Document()
			if update.Lookup("$set", "lastSenderId").StringValue() != "peer" || update.Lookup("$inc", "revision").AsInt64() != 1 || update.Lookup("$inc", "unread").Type != 0 || update.Lookup("$set", "unread").Type != 0 {
				t.Fatal(update)
			}
		})
	}
}
func TestRequesterCanKeepWritingWhileInvitationsArePending(t *testing.T) {
	for _, group := range []bool{false, true} {
		mine := ownedChat()
		mine.MemberIDs = []string{"me"}
		mine.ContactGroup = group
		mine.Unread = new(int32(0))
		mine.LastMessage = "First"
		var replies []bson.D
		for range 2 {
			access := chatAccess()
			access[0] = chatRows(api.ChatCollection, mine)
			replies = append(replies, access...)
			replies = append(replies, mt.Written(1), mt.Written(1), chatRows("users", bson.M{"userId": "me"}))
		}
		c, commands := messageChat(t, replies...)
		for _, text := range []string{"Second", "Third"} {
			out, status := c.WriteMessage(t.Context(), "chat", "", "send", "", text, dto.MessageRequest{Text: text})
			if status != 200 || out["text"] != text || out["mine"] != true {
				t.Fatal(group, status, out, len(*commands))
			}
		}
		if len(*commands) != len(replies) {
			t.Fatal(len(*commands))
		}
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
func TestQuoteUsesTheStoredSender(t *testing.T) {
	source := bson.M{"_id": "source", "sender": "Pat", "senderAvatar": bson.M{"id": "peer"}}
	c, commands := messageChat(t, mt.Written(1), chatRows("messages", source), mt.Written(1), mt.Written(1), mt.Written(1), chatRows("users", bson.M{"userId": "me"}))
	m := messageRow("me")
	m.ReplyTo = &document.ChatMessageReplyRecord{ID: "source", Sender: "wrong"}
	_, status := c.InsertMessage(t.Context(), []api.Chat{ownedChat()}, &m, "me", true, "", "")
	if status != 200 || m.ReplyTo.Sender != "Pat" || m.ReplyTo.SenderID != "peer" || (*commands)[1].Lookup("projection", "sender").AsInt64() != 1 {
		t.Fatal(status, m.ReplyTo)
	}
}

func TestNewMessageUnreadAndDeletedQuote(t *testing.T) {
	mine := ownedChat()
	peer := api.Chat{MongoID: "p", OwnerUserID: "peer", ChatID: "chat", ChannelType: "contact", Unread: new(int32(2))}
	c, commands := messageChat(t, mt.Written(1), chatRows("messages", bson.M{"_id": "gone", "deletedAtIso": "2026-03-01T10:00:00Z", "senderAvatar": bson.M{"gender": "deleted"}}), mt.Written(1), mt.Written(2), mt.Written(2), chatRows("users", bson.M{"userId": "me"}))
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
	c, commands := messageChat(t, chatRows(api.ChatCollection, ownedChat()), chatRows("messages", item), count(14001), chatRows("messages", bson.M{"id": "z", "sentAtIso": item.SentAtISO}), count(14005), chatRows("messages", item, other, item), chatRows("users", bson.M{"userId": "peer"}), count(2))
	out, status := c.Messages(t.Context(), "chat", "", "m", 2, false)
	if status != 200 || out["total"] != int64(14005) || out["nextCursor"] != (chatCursor{ID: other.ID, At: other.SentAtISO}).encode() || out["notificationUnread"] != int64(2) || len(out["items"].([]bson.M)) != 2 || len(*commands) != 8 {
		t.Fatal(out, status, len(*commands))
	}
	if (*commands)[3].Lookup("skip").AsInt64() != 1 || (*commands)[5].Lookup("filter", "$or", "1", "id", "$lt").StringValue() != "z" || (*commands)[6].Lookup("filter", "userId", "$in").Array().Index(0).StringValue() != "peer" {
		t.Fatal("target page or profile filter")
	}
	c, commands = messageChat(t, chatRows(api.ChatCollection, ownedChat()), count(14006), chatRows("messages", item), chatRows("users", bson.M{"userId": "peer"}), count(2))
	out, status = c.Messages(t.Context(), "chat", out["nextCursor"].(string), "", 3, false)
	if status != 200 || out["nextCursor"] != nil || (*commands)[2].Lookup("filter", "$or", "1", "id", "$lt").StringValue() != other.ID {
		t.Fatal(out, status)
	}
}

func TestArchivedMessagePageUsesTheOwnerCutoffWithoutMarkingRead(t *testing.T) {
	m := messageRow("peer")
	first := "2026-01-02T03:04:06.100Z"
	m.PreviousText = []document.ChatMessageText{{Text: m.Text}, {Text: "first edit", EditedAtISO: first}}
	m.Text, m.EditedAtISO = "last edit", "2026-01-02T03:04:07Z"
	for _, tc := range []struct{ at, want string }{
		{m.SentAtISO, "original"}, {first, "first edit"}, {"2026-01-02T03:04:06.100000001Z", "first edit"}, {m.EditedAtISO, "last edit"},
	} {
		room := ownedChat()
		room.ArchivedAtISO = tc.at
		count := chatRows("counts", bson.M{"n": 1})
		c, commands := messageChat(t, chatRows(api.ChatCollection), chatRows(api.ChatCollection, room), count, chatRows("messages", m), chatRows("users", bson.M{"userId": "peer"}), count)
		out, status := c.Messages(t.Context(), "chat", "", "", 10, true)
		if status != 200 || out["read"] != nil || len(*commands) != 6 || out["items"].([]bson.M)[0]["text"] != tc.want {
			t.Fatal(tc, status, out, len(*commands))
		}
		if (*commands)[1].Lookup("filter", "ownerUserId").StringValue() != "me" || (*commands)[3].Lookup("filter", "sentAtIso", "$lte").StringValue() != tc.at {
			t.Fatal("archive query is not scoped to the viewer and departure time")
		}
	}
}

func TestEditHistoryRejectsConcurrentWriteAndSkipsIdenticalRetry(t *testing.T) {
	m := messageRow("me")
	m.EditedAtISO = "2026-01-02T03:04:06Z"
	replies := append(chatAccess(), chatRows("messages", m))
	c, commands := messageChat(t, append(replies, mt.Written(0))...)
	_, status := c.WriteMessage(t.Context(), "chat", "m", "edit", "", "", dto.MessageRequest{Text: "concurrent"})
	if status != 409 || (*commands)[4].Lookup("updates", "0", "q", "editedAtIso").StringValue() != m.EditedAtISO {
		t.Fatal("a stale edit must not replace a more recent version", status)
	}
	c, commands = messageChat(t, append(replies, chatRows("users", bson.M{"userId": "me"}))...)
	_, status = c.WriteMessage(t.Context(), "chat", "m", "edit", "", "", dto.MessageRequest{Text: m.Text})
	if status != 200 || len(*commands) != 5 || (*commands)[4].Lookup("update").Type != 0 {
		t.Fatal("replaying an edit must not append another version", status)
	}
}

func TestArchivedNoticeOnlyRedactsUnidentifiedSystemText(t *testing.T) {
	c := Chats{Presentation: Presentation{ArchivedNotice: func(string) string { return "A member joined." }}}
	m := messageRow("peer")
	m.Sender = "System"
	m.ReplyTo = &document.ChatMessageReplyRecord{ID: "first", Sender: "System", Text: "Ava joined."}
	c.anonymizeOldNotice(&m)
	if m.Text != "original" || m.ReplyTo.Text != "A member joined." {
		t.Fatal(m)
	}
	m.SenderAvatar = &document.ChatAvatarRecord{Gender: "system"}
	m.SubjectUserID = "peer"
	c.anonymizeOldNotice(&m)
	if m.Text != "original" {
		t.Fatal("identified notice changed")
	}
	m.SubjectUserID = ""
	c.anonymizeOldNotice(&m)
	if m.Text != "A member joined." {
		t.Fatal("unidentified system message exposed")
	}
}

func TestArchivedPreviewGetsAnIDForLaterDeletion(t *testing.T) {
	m := messageRow("peer")
	room := ownedChat()
	room.LastMessage = m.Text
	c, commands := messageChat(t, chatRows(document.ChatMessageCollection, m), mt.Value(room), mt.Written(1))
	if err := c.ArchiveMember(t.Context(), &room, "2026-02-01T10:00:00Z"); err != nil {
		t.Fatal(err)
	}
	if len(*commands) != 3 || (*commands)[1].Lookup("update", "$set", "lastMessageId").StringValue() != m.ID {
		t.Fatal("missing archived message ID", *commands)
	}
}

func TestClearMessageFlagsPreservesSubject(t *testing.T) {
	for _, action := range []string{"pin", "reaction"} {
		m := messageRow("peer")
		m.PinnedByUserID = "me"
		m.PinnedAtISO = m.SentAtISO
		m.Reactions = []document.ChatMessageReactionRecord{{UserID: "me", Emoji: "old"}}
		if action == "pin" {
			m.DeletedAtISO = m.SentAtISO
		}
		latest := messageRow("peer")
		latest.SubjectUserID = "subject"
		c, cmd := messageChat(t, append(chatAccess(), mt.Rows("messages", m), mt.Written(1), mt.Rows("messages", latest), mt.Written(1), mt.Rows("users"))...)
		if _, status := c.WriteMessage(t.Context(), "chat", "m", action, "", "", dto.MessageRequest{}); status != 200 {
			t.Fatal(action, status)
		}
		var saved document.ChatMessage
		if err := bson.Unmarshal((*cmd)[4].Lookup("updates", "0", "u").Document(), &saved); err != nil || action == "pin" && saved.PinnedAtISO != "" || action == "reaction" && len(saved.Reactions) != 0 {
			t.Fatal(action, err)
		}
		update := (*cmd)[6].Lookup("updates", "0", "u").Document()
		if update.Lookup("$set", "lastSubjectUserId").StringValue() != "subject" || update.Lookup("$unset").Type != 0 {
			t.Fatal(update)
		}
	}
}
func TestStandaloneReplyAndSystemNotice(t *testing.T) {
	ctx := t.Context()
	m := messageRow("me")
	m.ReplyTo = &document.ChatMessageReplyRecord{ID: " "}
	c, cmd := messageChat(t, mt.Failure(), mt.Rows("users"))
	if _, status := c.InsertMessage(ctx, nil, &m, "me", false, "", ""); status != 503 || m.ReplyTo != nil {
		t.Fatal(status, m.ReplyTo)
	}
	if got, status := c.MessageDTO(ctx, &m, "me", false); status != 200 || got["replyTo"] != nil || len(*cmd) != 2 {
		t.Fatal(status, got)
	}
	m.SenderAvatar = nil
	m.SubjectUserID = "subject"
	m.Text = "left"
	c, cmd = messageChat(t, mt.Written(2), mt.Written(1), mt.Rows("users", bson.M{"userId": "me"}), mt.Failure())
	rooms := []api.Chat{{}, ownedChat(), {MongoID: "orphan"}}
	if err := c.applyNewMessage(ctx, rooms, &m, ""); err != nil {
		t.Fatal(err)
	}
	fields := (*cmd)[0].Lookup("updates", "0", "u", "$set").Document()
	if fields.Lookup("unread").AsInt64() != 5 || fields.Lookup("lastSenderId").StringValue() != "" || fields.Lookup("lastSubjectUserId").StringValue() != "subject" {
		t.Fatal(fields)
	}
	if _, status := c.deliverMessage(ctx, &m, "", rooms, true); status != 503 || len(*cmd) != 4 {
		t.Fatal(status, len(*cmd))
	}
	m.DeletedAtISO = m.SentAtISO
	if summaryFields(&m)["lastSubjectUserId"] != nil {
		t.Fatal("deleted subject visible")
	}
}

func TestEventAttachmentAndArchivedTarget(t *testing.T) {
	ctx := t.Context()
	room := ownedChat()
	room.ChannelType = "event"
	access := chatAccess()
	access[0] = mt.Rows("chats", room)
	c, cmd := messageChat(t, append(access, mt.Failure())...)
	req := dto.MessageRequest{Attachments: []document.ChatMessageAttachmentRecord{{Type: "image", URL: "photo"}}}
	if _, status := c.WriteMessage(ctx, "chat", "", "send", "", "", req); status != 503 || len(*cmd) != 4 || (*cmd)[3].Lookup("insert").Type == 0 {
		t.Fatal(status, len(*cmd))
	}
	m := messageRow("peer")
	room.ArchivedAtISO = m.SentAtISO
	room.LastMessageID = m.ID
	count := mt.Rows("counts", bson.M{"n": 1})
	c, cmd = messageChat(t, mt.Rows("chats"), mt.Rows("chats", room), mt.Rows("messages", m), count, mt.Rows("messages", m), mt.Rows("users"), count, mt.Value(nil))
	if got, status := c.Messages(ctx, "chat", "0", m.ID, 1, true); status != 200 || got["items"].([]bson.M)[0]["text"] != m.Text {
		t.Fatal(got, status)
	}
	if err := c.ArchiveMember(ctx, &room, m.SentAtISO); err != nil || len(*cmd) != 8 {
		t.Fatal(err, len(*cmd))
	}
	c.Channels = map[string]string{"custom": "another"}
	if inc := c.counterUpdate(&room, 1)["$inc"].(bson.M); len(inc) != 2 {
		t.Fatal(inc)
	}
}
func TestOwnMessageDoesNotEmitReadEvent(t *testing.T) {
	room := ownedChat()
	room.Unread = nil
	count := mt.Rows("counts", bson.M{"n": 1})
	c, cmd := messageChat(t, mt.Rows("chats", room), mt.Rows("messages", messageRow("me")), count, mt.Rows("messages", messageRow("me")), mt.Rows("users"), count)
	selected := false
	c.Notifications.InboxAccounts = func(demo bool) accounts.DeliveryAccounts { selected = !demo; return nil }
	got, status := c.Messages(t.Context(), "chat", "0", "m", 10, true)
	if status != 200 || got["read"] != nil || !selected || len(*cmd) != 6 {
		t.Fatal(status, got, selected, len(*cmd))
	}
}
