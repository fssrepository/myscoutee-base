package service

import (
	"context"
	"encoding/json"
	"maps"
	"net"
	"os"
	"strconv"
	"strings"
	"sync"
	"time"

	"go.mongodb.org/mongo-driver/v2/bson"

	"github.com/fssrepository/myscoutee-base/server/go/common/redis"
	"github.com/fssrepository/myscoutee-base/server/go/common/util"
	"github.com/fssrepository/myscoutee-base/server/go/domain/chat/mapper"
)

type roomKey struct {
	demo bool
	id   string
}

type Session struct {
	ID, User   string
	Host       string
	callMinute int64
	calls      int
	room       roomKey
	send       chan []byte
	cancel     context.CancelFunc
}

func (s *Session) Messages() <-chan []byte { return s.send }
func (s *Session) Send(value bson.M) {
	if data, err := json.Marshal(value); err == nil {
		s.queue(data)
	}
}

func (s *Session) queue(data []byte) {
	select {
	case s.send <- data:
	default:
		s.cancel()
	}
}

type SessionRegistry struct {
	calls     map[roomKey]*callRoom
	available bool
	mu        sync.RWMutex
	rooms     map[roomKey]map[string]*Session
}

func StartSessions(ctx context.Context, client redis.Client) *SessionRegistry {
	registry := &SessionRegistry{calls: map[roomKey]*callRoom{}, rooms: map[roomKey]map[string]*Session{}}
	go registry.consume(ctx, client)
	go registry.probeCalls(ctx, (&net.Dialer{}).DialContext)
	return registry
}

func (r *SessionRegistry) Register(demo bool, chat, user string, cancel context.CancelFunc) *Session {
	s := &Session{ID: util.UUID(), User: user, room: roomKey{demo, chat}, send: make(chan []byte, 128), cancel: cancel}
	r.mu.Lock()
	defer r.mu.Unlock()
	if r.rooms[s.room] == nil {
		r.rooms[s.room] = map[string]*Session{}
	}
	r.rooms[s.room][s.ID] = s
	return s
}

func (r *SessionRegistry) Unregister(s *Session) {
	r.mu.Lock()
	defer r.mu.Unlock()
	delete(r.rooms[s.room], s.ID)
	r.leave(s)
	if len(r.rooms[s.room]) == 0 {
		delete(r.rooms, s.room)
	}
}

// Cancelling the socket runs its normal Unregister and call leave path.
func (r *SessionRegistry) disconnect(demo bool, chat, user string) {
	r.mu.RLock()
	defer r.mu.RUnlock()
	for _, session := range r.rooms[roomKey{demo, chat}] {
		if session.User == user {
			session.cancel()
		}
	}
}

func (r *SessionRegistry) Connected(demo bool, chat, user string) bool {
	r.mu.RLock()
	defer r.mu.RUnlock()
	for _, s := range r.rooms[roomKey{demo, chat}] {
		if s.User == user {
			return true
		}
	}
	return false
}

type sessionReader interface {
	ReadSessionPayloads(context.Context, string, string, time.Duration, func(string, bool)) (string, error)
}

func (r *SessionRegistry) consume(ctx context.Context, client sessionReader) {
	ms, err := strconv.Atoi(os.Getenv("CHAT_STREAM_BLOCK_MS"))
	if err != nil {
		ms = 10000
	}
	last := "0-0"
	for ctx.Err() == nil {
		next, err := client.ReadSessionPayloads(ctx, chatStream, last, time.Duration(ms)*time.Millisecond, r.broadcast)
		if next != last {
			last = next
			continue
		}
		pause := 10 * time.Millisecond
		if err != nil {
			pause = time.Second
		}
		select {
		case <-ctx.Done():
			return
		case <-time.After(pause):
		}
	}
}

func (r *SessionRegistry) broadcast(raw string, demo bool) {
	var event bson.M
	if json.Unmarshal([]byte(raw), &event) != nil {
		return
	}
	key := roomKey{demo, mapper.Text(event, "chatId")}
	r.mu.RLock()
	defer r.mu.RUnlock()
	recipients, limited := event["recipientIds"].(map[string]any)
	delete(event, "recipientIds")
	views, _ := event["viewerMessages"].(map[string]any)
	delete(event, "viewerMessages")
	var cache [2][]byte
	for _, s := range r.rooms[key] {
		if limited && recipients[s.User] != true {
			continue
		}
		if message, ok := views[s.User]; ok {
			frame := SocketFrame("message", key.id)
			frame["message"] = message
			s.Send(frame)
			continue
		}
		variant := 0
		if mapper.Text(event, "senderId") == s.User {
			variant = 1
		}
		if cache[variant] == nil {
			cache[variant], _ = json.Marshal(socketEvent(event, variant == 1))
		}
		s.queue(cache[variant])
	}
}

func SocketFrame(kind, id string) bson.M {
	return bson.M{"type": kind, "chatId": id, "message": nil, "typing": nil, "read": nil, "messageId": nil, "clientId": nil, "error": nil}
}

func socketEvent(event bson.M, mine bool) bson.M {
	kind := strings.ToLower(mapper.Text(event, "type"))
	frame := SocketFrame(kind, mapper.Text(event, "chatId"))
	switch kind {
	case "typing":
		frame["typing"] = bson.M{"userId": event["senderId"], "userName": event["senderName"], "userInitials": event["senderInitials"], "userGender": event["senderGender"], "typing": event["typing"]}
	case "read":
		frame["read"] = bson.M{"userId": event["senderId"], "userInitials": event["senderInitials"], "userGender": event["senderGender"], "userImageUrl": event["senderImageUrl"], "messageIds": event["messageIds"], "readAtIso": event["readAtIso"], "unread": event["unread"]}
	default:
		m := maps.Clone(event)
		for _, key := range []string{"type", "chatId", "typing", "messageIds", "readAtIso", "unread"} {
			delete(m, key)
		}
		m["mine"] = mine
		frame["type"] = "message"
		frame["message"] = m
	}
	return frame
}
