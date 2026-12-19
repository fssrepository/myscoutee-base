package service

import "testing"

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
