package service

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"io"
	"net"
	"strings"
	"testing"
	"testing/synctest"
	"time"

	"github.com/fssrepository/myscoutee-base/server/go/common/util"
	"github.com/fssrepository/myscoutee-base/server/go/domain/chat/api"
	"go.mongodb.org/mongo-driver/v2/bson"
	"go.mongodb.org/mongo-driver/v2/mongo"
)

type stunReply struct {
	net.Conn
	t        *testing.T
	failure  string
	closed   bool
	response []byte
}

func (s *stunReply) Close() error { s.closed = true; return nil }
func (s *stunReply) SetDeadline(when time.Time) error {
	if when.IsZero() {
		s.t.Error("no deadline")
	}
	return nil
}
func (s *stunReply) Write(data []byte) (int, error) {
	if s.failure == "write" {
		return 0, io.ErrClosedPipe
	}
	if len(data) != 20 || !bytes.Equal(data[:8], []byte{0, 1, 0, 0, 0x21, 0x12, 0xa4, 0x42}) {
		s.t.Error("invalid binding request")
	}
	s.response = bytes.Clone(data)
	s.response[0] = 1
	return len(data), nil
}
func (s *stunReply) Read(dst []byte) (int, error) {
	switch s.failure {
	case "read":
		return 0, io.ErrUnexpectedEOF
	case "short":
		return copy(dst, s.response[:19]), nil
	case "type":
		s.response[0] = 0
	case "length":
		s.response[3] = 4
	case "transaction":
		s.response[19] ^= 1
	}
	return copy(dst, s.response), nil
}
func TestCallAvailabilityRequiresMatchingBindingReply(t *testing.T) {
	t.Setenv("CHAT_CALL_STUN_HEALTH_HOST", "probe.example")
	for _, failure := range []string{"dial", "write", "read", "short", "type", "length", "transaction", ""} {
		conn := &stunReply{t: t, failure: failure}
		ok := stunAvailable(t.Context(), func(ctx context.Context, network, addr string) (net.Conn, error) {
			if _, ok := ctx.Deadline(); !ok || network != "udp" || addr != "probe.example:3478" {
				t.Fatal(network, addr)
			}
			if failure == "dial" {
				return nil, io.ErrClosedPipe
			}
			return conn, nil
		})
		if ok != (failure == "") || conn.closed != (failure != "dial") {
			t.Error(failure, ok, conn.closed)
		}
	}
}

func TestCallAvailabilityOnlyBroadcastsChanges(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		ctx, cancel := context.WithCancel(t.Context())
		defer cancel()
		registry := &SessionRegistry{rooms: map[roomKey]map[string]*Session{}}
		a, b := callSession(t, registry, "a", false), callSession(t, registry, "b", true)
		attempts := 0
		go registry.probeCalls(ctx, func(context.Context, string, string) (net.Conn, error) {
			attempts++
			if attempts == 3 {
				return nil, io.ErrClosedPipe
			}
			return &stunReply{t: t}, nil
		})
		for i := range 3 {
			if i > 0 {
				time.Sleep(5 * time.Second)
			}
			synctest.Wait()
			for _, s := range []*Session{a, b} {
				if i == 1 {
					if len(s.Messages()) != 0 {
						t.Fatal("repeated announcement")
					}
				} else if callEvent(t, s, "availability")["available"] != (i == 0) {
					t.Fatal(i)
				}
			}
		}
		cancel()
		synctest.Wait()
		if attempts != 3 {
			t.Fatal(attempts)
		}
	})
}

func TestCallRejectsInvalidMembershipAndFrames(t *testing.T) {
	t.Setenv("CHAT_CALL_STUN_URLS", "stun:node.example,stun:second.example")
	registry := &SessionRegistry{rooms: map[roomKey]map[string]*Session{}, calls: map[roomKey]*callRoom{}, available: true}
	s := callSession(t, registry, "me", false)
	id := util.UUID()
	join := callRequest{Action: "join", CallID: id, NodeID: "owned-0", Bundle: "YQ==", ClientID: util.UUID()}
	send := func(req callRequest, admin, want bool) {
		t.Helper()
		chat, _ := chatFixture(t, chatRows(api.ChatCollection, bson.M{"id": "chat", "ownerUserId": "me"}))
		chat.Sessions = registry
		chat.Moderate = func(context.Context, *mongo.Database, *api.Chat, bson.M) (bool, error) { return admin, nil }
		data, err := json.Marshal(req)
		if err != nil || chat.call(t.Context(), s, data) != want {
			t.Fatalf("%s expected %v", req.Action, want)
		}
	}
	for _, change := range []func(*callRequest){
		func(r *callRequest) { r.CallID = "bad" },
		func(r *callRequest) { r.Bundle = strings.Repeat("a", 8193) },
		func(r *callRequest) { r.Bundle = "!" },
		func(r *callRequest) { r.ClientID = "invalid" },
		func(r *callRequest) { r.NodeID = "other" },
		func(r *callRequest) { r.Action = "leave" },
	} {
		bad := join
		change(&bad)
		send(bad, false, false)
	}
	registry.available = false
	send(join, false, false)
	registry.available = true
	if len(registry.calls) != 0 || len(s.Messages()) != 0 {
		t.Fatal("invalid join created a room")
	}
	send(join, true, true)
	callEvent(t, s, "roster")
	send(join, true, true)
	callEvent(t, s, "roster")
	send(callRequest{Action: "configuration"}, false, true)
	callEvent(t, s, "configuration")
	callEvent(t, s, "invite")
	for _, bad := range []callRequest{
		{Action: "mute", TargetSessionID: s.ID, Muted: new(true)},
		{Action: "mute", TargetSessionID: s.ID},
		{Action: "mute", TargetSessionID: "other", Muted: new(true)},
		{Action: "signal", Data: new(strings.Repeat("x", 49153))},
		{Action: "signal", Data: new("data"), TargetSessionID: "unknown"},
		{Action: "signal"},
		{Action: "commit", Data: new("data")},
		{Action: "join", NodeID: "owned-1", Bundle: join.Bundle, ClientID: join.ClientID},
		{Action: "join", NodeID: join.NodeID, Bundle: "Yg==", ClientID: join.ClientID},
		{Action: "unknown"},
	} {
		bad.CallID = id
		send(bad, true, false)
	}
	stale := join
	stale.CallID = util.UUID()
	send(stale, true, false)
	room := registry.calls[s.room]
	if len(room.participants) != 1 || len(room.muted) != 0 || room.epoch != 0 || len(s.Messages()) != 0 {
		t.Fatal("rejected action affected the room")
	}
	room.participants = make([]participant, 16)
	send(join, false, false)
	send(callRequest{Action: "leave", CallID: id}, false, false)
	registry.Unregister(s)
	send(join, false, false)
}

func TestCallRejectsMissingAccessAndModerationErrors(t *testing.T) {
	registry := &SessionRegistry{rooms: map[roomKey]map[string]*Session{}}
	s := callSession(t, registry, "me", false)
	chat, commands := chatFixture(t, chatRows(api.ChatCollection), chatRows(api.ChatCollection, bson.M{"id": "chat", "ownerUserId": "me"}))
	chat.Sessions = registry
	chat.Moderate = func(context.Context, *mongo.Database, *api.Chat, bson.M) (bool, error) {
		return false, errors.New("offline")
	}
	join := json.RawMessage(`{"action":"join"}`)
	if chat.call(t.Context(), s, json.RawMessage("{")) || len(*commands) != 0 {
		t.Fatal("parsed invalid request")
	}
	if chat.call(t.Context(), s, join) || len(*commands) != 1 {
		t.Fatal("missing chat did not reject the first join")
	}
	if chat.call(t.Context(), s, join) || len(*commands) != 2 {
		t.Fatal("moderation failure did not reject the second join")
	}
}

func TestCallRateWindowResetsOnNextMinute(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		c := Chats{}
		s := &Session{}
		for range 512 {
			if c.call(t.Context(), s, json.RawMessage("{")) {
				t.Fatal("invalid request accepted")
			}
		}
		if s.calls != 512 || c.call(t.Context(), s, json.RawMessage("{}")) {
			t.Fatal("call limit ignored")
		}
		time.Sleep(time.Minute)
		if c.call(t.Context(), s, json.RawMessage("{")) || s.calls != 1 {
			t.Fatal("call rate window not reset")
		}
	})
}
