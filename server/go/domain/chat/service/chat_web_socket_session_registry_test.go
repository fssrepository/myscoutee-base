package service

import (
	"encoding/json"
	"strings"
	"testing"

	"github.com/fssrepository/myscoutee-base/server/go/domain/chat/api"
	"github.com/fssrepository/myscoutee-base/server/go/domain/chat/document"
	"go.mongodb.org/mongo-driver/v2/bson"
)

func TestChatStreamIsolation(t *testing.T) {
	sessions := SessionRegistry{rooms: map[roomKey]map[string]*Session{}}
	real := sessions.Register(false, "same", "alice", func() {})
	demo := sessions.Register(true, "same", "bob", func() {})
	if sessions.Connected(true, "same", "alice") || sessions.Connected(false, "same", "bob") {
		t.Fatal("wrong session mode for presence")
	}
	const event = `{"chatId":"same","type":"typing","senderId":"sender","typing":true}`
	sessions.broadcast(event, true)
	if len(real.send) != 0 || len(demo.send) != 1 {
		t.Fatal("incorrect recipients for demo event")
	}
	sessions.broadcast(event, false)
	if len(real.send) != 1 || len(demo.send) != 1 {
		t.Fatal("incorrect recipients for real event")
	}
}

func TestChatStreamExcludesDepartedSessions(t *testing.T) {
	sessions := SessionRegistry{rooms: map[roomKey]map[string]*Session{}}
	left := sessions.Register(false, "direct", "alice", func() {})
	active := sessions.Register(false, "direct", "bob", func() {})
	for _, kind := range []string{"message", "typing", "read"} {
		sessions.broadcast(`{"chatId":"direct","type":"`+kind+`","senderId":"bob","recipientIds":{"bob":true}}`, false)
		if len(left.send) != 0 || len(active.send) != 1 || strings.Contains(string(<-active.send), "recipientIds") {
			t.Fatalf("wrong delivery for %s", kind)
		}
	}
}

func TestChatStreamSharedMembersSeeNamesAndPhotosWithoutProfileLinks(t *testing.T) {
	profiles := map[string]bson.M{
		"a": {"userId": "a", "blockedUserIds": bson.A{"b"}, "images": bson.A{"alice.png"}},
		"b": {"userId": "b", "images": bson.A{"bob.png"}},
		"c": {"userId": "c"},
	}
	sessions := SessionRegistry{rooms: map[roomKey]map[string]*Session{}}
	a := sessions.Register(false, "chat", "a", func() {})
	b := sessions.Register(false, "chat", "b", func() {})
	c := sessions.Register(false, "chat", "c", func() {})
	for _, scenario := range []struct {
		sender, reader *Session
		name           string
	}{{a, b, "Alice"}, {b, a, "Bob"}} {
		m := messageRow(scenario.sender.User)
		m.Sender = scenario.name
		m.ReadBy = []document.ChatReadAvatarRecord{{ID: scenario.sender.User}}
		m.Reactions = []document.ChatMessageReactionRecord{{UserID: scenario.sender.User, UserName: scenario.name}}
		m.ReplyTo = &document.ChatMessageReplyRecord{ID: "first", SenderID: scenario.sender.User, Sender: scenario.name, Text: "prior"}
		event := (Chats{}).messageEvent(&m, profiles, []string{scenario.sender.User}, []string{"a", "b", "c"})
		if views := event["viewerMessages"].(bson.M); len(views) != 1 || views[scenario.reader.User] == nil {
			t.Fatal(views)
		}
		raw, err := json.Marshal(event)
		if err != nil {
			t.Fatal(err)
		}
		sessions.broadcast(string(raw), false)
		for _, session := range []*Session{a, b, c} {
			if len(session.send) != 1 {
				t.Fatal(session.User, len(session.send))
			}
			payload := <-session.send
			var frame struct{ Message map[string]any }
			if err := json.Unmarshal(payload, &frame); err != nil || strings.Contains(string(payload), "viewerMessages") {
				t.Fatal(string(payload))
			}
			view := frame.Message
			quote := view["replyTo"].(map[string]any)
			if view["text"] != "original" || quote["text"] != "prior" || view["mine"] != (session == scenario.sender) {
				t.Fatal(view)
			}
			if session == scenario.reader {
				if view["senderHidden"] == true || view["senderId"] != "" || view["senderImageUrl"] == "" || quote["sender"] != scenario.name || view["senderName"] != scenario.name || len(view["readBy"].([]any)) != 0 || len(view["reactions"].([]any)) != 0 {
					t.Fatal(view)
				}
			} else if view["senderName"] != scenario.name || view["senderImageUrl"] == "" || quote["sender"] != scenario.name || len(view["readBy"].([]any)) != 1 || len(view["reactions"].([]any)) != 1 {
				t.Fatal(view)
			}
		}
		if m.Sender != scenario.name || m.ReplyTo.Sender != scenario.name {
			t.Fatal("stored message changed")
		}
	}
}

func TestChatStreamReadAndTypingVisibility(t *testing.T) {
	rooms := []api.Chat{{OwnerUserID: "a", ContactGroup: true}, {OwnerUserID: "b"}, {OwnerUserID: "c"}}
	for _, sender := range []string{"a", "b"} {
		hits := []any{bson.M{"userId": "a", "blockedUserIds": bson.A{"b"}}}
		if sender == "b" {
			hits = append(hits, bson.M{"userId": "b"})
		}
		c, commands := chatFixture(t, chatRows("users", hits...))
		recipients, err := c.activityRecipients(t.Context(), rooms, sender)
		if err != nil || len(*commands) != 1 || len(recipients) != 2 || recipients["c"] != true || recipients[sender] != true {
			t.Fatal(recipients, err)
		}
	}
}
