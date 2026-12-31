package service

import (
	"encoding/json"
	"slices"
	"testing"

	"github.com/fssrepository/myscoutee-base/server/go/common/util"
	"github.com/fssrepository/myscoutee-base/server/go/domain/chat/api"
	"go.mongodb.org/mongo-driver/v2/bson"
)

func callSession(t *testing.T, r *SessionRegistry, user string, demo bool) *Session {
	t.Helper()
	s := r.Register(demo, "chat", user, func() { t.Error("unexpected disconnect") })
	s.Host = "node.example:443"
	t.Cleanup(func() { r.Unregister(s) })
	return s
}
func callEvent(t *testing.T, s *Session, kind string) map[string]any {
	t.Helper()
	select {
	case raw := <-s.Messages():
		var event map[string]any
		if err := json.Unmarshal(raw, &event); err != nil || event["chatId"] != s.room.id || event["kind"] != kind || event["type"] != "call" {
			t.Fatalf("expected %s, got %s", kind, raw)
		}
		return event
	default:
		t.Fatalf("missing %s event for %s", kind, s.User)
		return nil
	}
}
func TestCallRoomMembershipModerationAndEpoch(t *testing.T) {
	t.Setenv("CHAT_CALL_STUN_URLS", "stun:node.example:3478")
	registry := &SessionRegistry{calls: map[roomKey]*callRoom{}, rooms: map[roomKey]map[string]*Session{}, available: true}
	a, b, c, demo := callSession(t, registry, "a", false), callSession(t, registry, "b", false), callSession(t, registry, "c", false), callSession(t, registry, "a", true)
	id := util.UUID()
	send := func(s *Session, req callRequest, want bool) {
		t.Helper()
		chat, _ := chatFixture(t, chatRows(api.ChatCollection, bson.M{"id": "chat", "ownerUserId": s.User}))
		chat.Profile = bson.M{"userId": s.User}
		if s == a {
			chat.Profile["hostTier"] = "admin"
		}
		chat.Sessions = registry
		req.CallID = id
		raw, err := json.Marshal(req)
		if err != nil || chat.call(t.Context(), s, raw) != want {
			t.Fatalf("%s %s want %t", s.User, req.Action, want)
		}
	}
	send(a, callRequest{Action: "configuration"}, true)
	if callEvent(t, a, "configuration")["available"] != true {
		t.Fatal("unavailable")
	}
	join := callRequest{Action: "join", NodeID: "owned-0", Bundle: "YQ==", ClientID: util.UUID(), Video: true}
	send(a, join, true)
	callEvent(t, a, "roster")
	callEvent(t, b, "invite")
	callEvent(t, c, "invite")
	send(b, join, false)
	send(c, callRequest{Action: "decline"}, true)
	callEvent(t, a, "declined")
	join.ClientID = util.UUID()
	send(b, join, true)
	callEvent(t, a, "roster")
	callEvent(t, b, "roster")
	join.ClientID = util.UUID()
	send(c, join, true)
	for _, s := range []*Session{a, b, c} {
		msg := callEvent(t, s, "roster")
		if msg["selfSessionId"] != s.ID || len(msg["participants"].([]any)) != 3 {
			t.Fatal(msg)
		}
	}
	mute := callRequest{Action: "mute", TargetSessionID: b.ID, Muted: new(true)}
	send(c, mute, false)
	send(a, mute, true)
	for _, s := range []*Session{a, b, c} {
		roster := callEvent(t, s, "roster")["participants"].([]any)
		if roster[1].(map[string]any)["mutedByAdmin"] != true {
			t.Fatal(roster)
		}
	}
	observer := callSession(t, registry, "observer", false)
	commit := callRequest{Action: "commit", Epoch: new(int64(0)), Data: new("update")}
	send(b, commit, false)
	send(a, commit, true)
	send(a, commit, false)
	if callEvent(t, a, "committed")["epoch"] != float64(1) {
		t.Fatal("epoch not advanced")
	}
	callEvent(t, b, "mls")
	callEvent(t, c, "mls")
	if len(observer.Messages()) != 0 {
		t.Fatal("nonparticipant received call update")
	}
	signal := callRequest{Action: "signal", TargetSessionID: b.ID, Data: new("frame")}
	send(b, signal, false)
	send(a, signal, true)
	// The Java contract requires every other MLS participant to consume the frame.
	for _, s := range []*Session{b, c} {
		msg := callEvent(t, s, "signal")
		if msg["senderSessionId"] != a.ID || msg["data"] != "frame" {
			t.Fatal(msg)
		}
	}
	send(a, callRequest{Action: "leave"}, true)
	callEvent(t, b, "roster")
	callEvent(t, c, "roster")
	registry.Unregister(b)
	callEvent(t, c, "roster")
	send(c, callRequest{Action: "leave"}, true)
	callEvent(t, c, "ended")
	callEvent(t, a, "ended")
	if len(demo.Messages()) != 0 || len(registry.calls) != 0 || registry.Connected(false, "chat", "b") {
		t.Fatal("room leaked across sessions")
	}
}
func TestCallConfiguration(t *testing.T) {
	t.Setenv("CHAT_CALL_STUN_URLS", "")
	t.Setenv("CHAT_CALL_STUN_PORT", "3479")
	if nodes := callNodes("[::1]:8080"); len(nodes) != 1 || !slices.Equal(nodes[0]["urls"].([]string), []string{"stun:[::1]:3479"}) {
		t.Fatal(nodes)
	}
	t.Setenv("CHAT_CALL_STUN_URLS", "stun:one, stuns:two")
	if nodes := callNodes(""); len(nodes) != 2 || nodes[1]["id"] != "owned-1" {
		t.Fatal(nodes)
	}
	t.Setenv("CHAT_CALL_STUN_URLS", "stun:one,https://invalid")
	if callNodes("") != nil {
		t.Fatal("invalid configuration accepted")
	}
}

func TestCallNodesRequireHostForDefaultDiscovery(t *testing.T) {
	t.Setenv("CHAT_CALL_STUN_URLS", "")
	t.Setenv("CHAT_CALL_STUN_PORT", "3478")
	for _, host := range []string{"", ":443", "[]:8080", "bad/path"} {
		if nodes := callNodes(host); len(nodes) != 0 {
			t.Errorf("%q generated %v", host, nodes)
		}
	}
	if nodes := callNodes("chat.example"); len(nodes) != 1 || nodes[0]["urls"].([]string)[0] != "stun:chat.example:3478" {
		t.Fatal(nodes)
	}
}
