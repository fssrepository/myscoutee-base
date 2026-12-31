package service

import (
	"context"
	"encoding/json"
	"testing"

	"github.com/fssrepository/myscoutee-base/server/go/domain/chat/api"
	mt "github.com/fssrepository/myscoutee-base/server/go/internal/mongotest"
	"go.mongodb.org/mongo-driver/v2/bson"
)

func TestSocketRequestDispatch(t *testing.T) {
	room := mt.Rows(api.ChatCollection, ownedChat())
	missing := mt.Rows(api.ChatCollection)
	const invalid = "Invalid chat request."
	const unavailable = "Unable to store chat update."
	read := `{"type":"read","messageIds":["m","m"," "]}`
	for _, tc := range []struct {
		name, body, kind, reason string
		replies                  []bson.D
	}{
		{"malformed", "{", "error", invalid, nil},
		{"unknown", `{"type":"extra"}`, "", "", nil},
		{"empty", `{"type":"message","text":" "}`, "", "", nil},
		{"invalid call", `{"type":"call","call":[]}`, "call", "Chat call request failed.", nil},
		{"access revoked", `{"type":"typing"}`, "error", "Chat not found.", []bson.D{missing}},
		{"typing", `{"type":" TYPING ","typing":true}`, "", "", []bson.D{room}},
		{"empty read", `{"type":"read","messageIds":[" "]}`, "", "", []bson.D{room}},
		{"read unavailable", read, "error", unavailable, []bson.D{room, mt.Failure()}},
		{"read update failed", read, "error", unavailable, []bson.D{room, mt.Rows("messages", messageRow("peer")), mt.Failure()}},
		{"own message read", read, "", "", []bson.D{room, mt.Rows("messages", messageRow("me"))}},
		{"missing id", `{"type":"edit","text":"new"}`, "error", invalid, nil},
		{"no room", `{"text":"new"}`, "error", "Authenticated user is not allowed to change messages in this chat.", []bson.D{missing}},
		{"missing message", `{"type":"delete","messageId":"m","clientId":"local"}`, "error", "Message not found.", append(chatAccess(), mt.Rows("messages"))},
		{"attachment only", `{"attachments":[{"type":"image","url":"image"}]}`, "error", unavailable, []bson.D{mt.Failure()}},
		{"send unavailable", `{"type":"message","text":"hello"}`, "error", unavailable, []bson.D{mt.Failure()}},
		{"sent", `{"type":"message","clientId":"local","text":"hello"}`, "ack", "", append(chatAccess(), mt.Written(1), mt.Written(1), mt.Written(1), mt.Rows("users", bson.M{"userId": "me"}))},
	} {
		t.Run(tc.name, func(t *testing.T) {
			c, cmd := messageChat(t, tc.replies...)
			session := callSession(t, c.Sessions, "me", false)
			c.SocketRequest(t.Context(), session, []byte(tc.body))
			if len(*cmd) != len(tc.replies) {
				t.Fatal(*cmd)
			}
			if tc.kind == "" {
				if len(session.Messages()) != 0 {
					t.Fatal("unexpected reply")
				}
				return
			}
			if len(session.Messages()) != 1 {
				t.Fatal("expected one response")
			}
			var frame struct {
				Type, ChatID, Error, MessageID, ClientID string
				Message                                  struct{ ID, Text string }
			}
			if err := json.Unmarshal(<-session.Messages(), &frame); err != nil || frame.Type != tc.kind || frame.ChatID != "chat" || frame.Error != tc.reason {
				t.Fatal(frame, err)
			}
			if tc.kind == "ack" && (frame.MessageID == "" || frame.MessageID != frame.Message.ID || frame.ClientID != "local" || frame.Message.Text != "hello") {
				t.Fatal(frame)
			}
			if tc.name == "missing message" && (frame.ClientID != "local" || frame.MessageID != "m") {
				t.Fatal(frame)
			}
		})
	}
}

func TestSlowSocketDisconnectsOnlyItsSession(t *testing.T) {
	ctx, cancel := context.WithCancel(t.Context())
	defer cancel()
	registry := SessionRegistry{rooms: map[roomKey]map[string]*Session{}}
	slow := registry.Register(false, "chat", "slow", cancel)
	fast := callSession(t, &registry, "fast", false)
	for range cap(slow.send) {
		slow.queue([]byte("buffered"))
	}
	if ctx.Err() != nil {
		t.Fatal("disconnected before queue was full")
	}
	registry.broadcast(`{"type":"typing","chatId":"chat","senderId":"actor"}`, false)
	if ctx.Err() == nil || len(fast.Messages()) != 1 || len(slow.Messages()) != cap(slow.send) {
		t.Fatal("slow receiver blocked the room")
	}
}
