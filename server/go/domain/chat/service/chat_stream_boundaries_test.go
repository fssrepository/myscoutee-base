package service

import (
	"context"
	"encoding/json"
	"strings"
	"testing"
	"testing/synctest"
	"time"

	"github.com/fssrepository/myscoutee-base/server/go/domain/chat/api"
	mt "github.com/fssrepository/myscoutee-base/server/go/internal/mongotest"
	"go.mongodb.org/mongo-driver/v2/bson"
)

type streamFixture struct {
	t         *testing.T
	cancel    context.CancelFunc
	calls     int
	start     time.Time
	payload   string
	retention time.Duration
}

func (s *streamFixture) ReadSessionPayloads(_ context.Context, key, last string, block time.Duration, send func(string, bool)) (string, error) {
	if key != chatStream || block != 5*time.Millisecond {
		s.t.Fatal(key, block)
	}
	s.calls++
	if s.calls == 1 {
		if last != "0-0" {
			s.t.Fatal(last)
		}
		send("invalid", false)
		send(`{"chatId":"chat","type":"typing"}`, false)
		return "1-0", nil
	}
	if last != "1-0" {
		s.t.Fatal(last)
	}
	switch s.calls {
	case 2:
		return last, nil
	case 3:
		return last, context.DeadlineExceeded
	default:
		s.cancel()
		return last, nil
	}
}
func (s *streamFixture) AppendSessionPayload(_ context.Context, key, payload string, demo bool) error {
	if !demo || key != chatStream {
		s.t.Fatal(key, demo)
	}
	s.payload = payload
	return nil
}
func (s *streamFixture) TrimByAge(_ context.Context, key string, age time.Duration) error {
	if key != chatStream || s.payload == "" {
		s.t.Fatal("premature trim")
	}
	s.retention = age
	return nil
}
func TestStreamRetryAndRetention(t *testing.T) {
	t.Setenv("CHAT_STREAM_BLOCK_MS", "5")
	synctest.Test(t, func(t *testing.T) {
		ctx, cancel := context.WithCancel(t.Context())
		defer cancel()
		r := &SessionRegistry{rooms: map[roomKey]map[string]*Session{}}
		session := callSession(t, r, "me", false)
		session.Send(bson.M{"invalid": make(chan int)})
		s := &streamFixture{t: t, cancel: cancel, start: time.Now()}
		r.consume(ctx, s)
		if s.calls != 4 || time.Since(s.start) != 1010*time.Millisecond || len(session.Messages()) != 1 {
			t.Fatal(s.calls, time.Since(s.start), len(session.Messages()))
		}
	})
	s := &streamFixture{t: t}
	publishEvent(t.Context(), s, bson.M{"bad": make(chan int)}, true)
	if s.payload != "" {
		t.Fatal("stored invalid payload")
	}
	publishEvent(t.Context(), s, bson.M{"chatId": "id"}, true)
	if s.payload != `{"chatId":"id"}` || s.retention != 30*24*time.Hour {
		t.Fatal(s.payload, s.retention)
	}
}

func TestStreamFiltersAndCallConfiguration(t *testing.T) {
	c, cmd := messageChat(t, mt.Failure(), mt.Failure(), mt.Rows("chats", ownedChat()), mt.Rows("chats", ownedChat()))
	ctx := t.Context()
	rooms := []api.Chat{ownedChat()}
	rooms[0].ContactGroup = true
	c.publish(ctx, bson.M{"type": "read"}, rooms)
	rooms[0].ContactGroup = false
	if _, err := c.activityRecipients(ctx, append(rooms, api.Chat{}, api.Chat{}), "me"); err == nil {
		t.Fatal("group bypassed privacy")
	}
	event := bson.M{"type": "message"}
	c.publish(ctx, event, []api.Chat{{ChannelType: "event"}})
	if event["recipientIds"] != nil || len(*cmd) != 2 {
		t.Fatal(event, len(*cmd))
	}
	m := messageRow("me")
	profiles := map[string]bson.M{"me": {"userId": "me", "blockedUserIds": bson.A{"missing", "you", "other"}}, "you": {"userId": "you"}, "other": {"userId": "other", "blockedUserIds": bson.A{"you"}}}
	views := c.messageEvent(&m, profiles, []string{"me", "you", "other"}, nil)["viewerMessages"].(bson.M)
	if len(views) != 3 {
		t.Fatal(views)
	}
	s := callSession(t, c.Sessions, "me", false)
	t.Setenv("CHAT_CALL_STUN_URLS", "bad")
	if c.call(ctx, s, json.RawMessage(`{"action":"configuration"}`)) {
		t.Fatal("invalid configuration")
	}
	t.Setenv("CHAT_CALL_STUN_URLS", "stun:node.example:3478")
	c.SocketRequest(ctx, s, []byte(`{"type":"call","call":{"action":"configuration"}}`))
	callEvent(t, s, "configuration")
	room := callRoom{participants: []participant{{SessionID: "gone"}}}
	room.roster(nil)
}
func TestChatNotificationVisibilityAndPreview(t *testing.T) {
	c, cmd := messageChat(t, mt.Failure())
	callSession(t, c.Sessions, "online", false)
	profiles := map[string]bson.M{"me": {"userId": "me", "blockedUserIds": bson.A{"blocked"}}, "blocked": {"userId": "blocked"}}
	rooms := []api.Chat{ownedChat()}
	dto := bson.M{"senderId": "me", "senderGender": "system"}
	if err := c.notifyRecipients(t.Context(), rooms, "chat", dto, profiles, []string{"offline"}); err != nil {
		t.Fatal(err)
	}
	delete(dto, "senderGender")
	if err := c.notifyRecipients(t.Context(), rooms, "chat", dto, profiles, []string{"me", "blocked", "online"}); err != nil || len(*cmd) != 0 {
		t.Fatal(err)
	}
	if err := c.notifyRecipients(t.Context(), rooms, "chat", dto, profiles, []string{"offline"}); err == nil || len(*cmd) != 1 {
		t.Fatal(err, len(*cmd))
	}
	for _, tc := range []struct{ name, text, sent, body, ms string }{
		{"Ada", strings.Repeat("x", 141), "2026-01-01T00:00:00Z", "Ada: " + strings.Repeat("x", 137) + "...", "1767225600000"},
		{"Ada", "", "", "Ada sent a message.", ""},
		{"", "", "1970-01-01T00:00:00Z", "New chat message", ""},
		{"", "hello", "", "hello", ""},
	} {
		got := chatNotification("", "room", bson.M{"senderName": tc.name, "text": tc.text, "sentAtIso": tc.sent}, []string{"offline"})
		if got.Body != tc.body || got.Payload["timestampMillis"] != tc.ms || got.Payload["text"] != tc.text {
			t.Fatal(got.Body, got.Payload)
		}
	}
}
