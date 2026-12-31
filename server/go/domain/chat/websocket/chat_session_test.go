package websocket

import (
	"context"
	"encoding/json"
	"io"
	"net/http"
	"net/http/httptest"
	"testing"
	"testing/synctest"
	"time"

	"github.com/coder/websocket"
	"github.com/fssrepository/myscoutee-base/server/go/common/redis"
	"github.com/fssrepository/myscoutee-base/server/go/domain/chat/api"
	"github.com/fssrepository/myscoutee-base/server/go/domain/chat/service"
	mt "github.com/fssrepository/myscoutee-base/server/go/internal/mongotest"
	"go.mongodb.org/mongo-driver/v2/bson"
	"go.mongodb.org/mongo-driver/v2/mongo"
)

type scriptedSocket struct {
	sent       bool
	written    chan []byte
	reply      []byte
	writeError error
}

func (s *scriptedSocket) Read(ctx context.Context) (websocket.MessageType, []byte, error) {
	if !s.sent {
		s.sent = true
		return websocket.MessageText, []byte("{"), nil
	}
	select {
	case <-ctx.Done():
		return 0, nil, ctx.Err()
	case s.reply = <-s.written:
		return websocket.MessageBinary, nil, nil
	}
}

func (s *scriptedSocket) Write(ctx context.Context, typ websocket.MessageType, data []byte) error {
	if s.writeError != nil {
		return s.writeError
	}
	if typ != websocket.MessageText {
		return io.ErrUnexpectedEOF
	}
	select {
	case <-ctx.Done():
		return ctx.Err()
	case s.written <- data:
		return nil
	}
}

func TestChatSessionInvalidTextAndDisconnect(t *testing.T) {
	for _, tc := range []struct {
		name string
		fail error
	}{{"binary", nil}, {"write failure", io.ErrClosedPipe}} {
		t.Run(tc.name, func(t *testing.T) {
			ctx, cancel := context.WithTimeout(t.Context(), 2*time.Second)
			defer cancel()
			offline, stop := context.WithCancel(ctx)
			stop()
			sessions := service.StartSessions(offline, redis.Client{})
			conn := &scriptedSocket{written: make(chan []byte), writeError: tc.fail}
			serveSession(ctx, conn, service.Chats{Sessions: sessions}, "room", "u", "chat.test")
			if ctx.Err() != nil || sessions.Connected(false, "room", "u") {
				t.Fatal("session was not released promptly")
			}
			if tc.fail == nil {
				var frame struct{ Type, ChatID, Error string }
				if json.Unmarshal(conn.reply, &frame) != nil || frame.Type != "error" || frame.ChatID != "room" || frame.Error != "Invalid chat request." {
					t.Fatal(string(conn.reply))
				}
			}
		})
	}
}

type acceptedSocket struct {
	scriptedSocket
	limit  int64
	closed bool
}

func (s *acceptedSocket) SetReadLimit(n int64) { s.limit = n }
func (s *acceptedSocket) CloseNow() error      { s.closed = true; return nil }
func TestAcceptedSessionHasBoundedReads(t *testing.T) {
	f := mt.New(t, mt.Rows("chats", bson.M{"id": "room", "ownerUserId": "me"}))
	stopped, cancel := context.WithCancel(t.Context())
	cancel()
	sessions := service.StartSessions(stopped, redis.Client{})
	c := service.Chats{Sessions: sessions, Directory: service.Directory{DB: f.DB}, Profile: bson.M{"userId": "me"}}
	conn := &acceptedSocket{scriptedSocket: scriptedSocket{written: make(chan []byte)}}
	ctx, stop := context.WithTimeout(t.Context(), 2*time.Second)
	defer stop()
	serve(ctx, httptest.NewRecorder(), httptest.NewRequest("GET", "/activities/chats/ws?chatId=room", nil), c, func(_ http.ResponseWriter, _ *http.Request, opts *websocket.AcceptOptions) (chatConnection, error) {
		if len(opts.OriginPatterns) == 0 {
			t.Fatal("missing origin rules")
		}
		return conn, nil
	})
	if ctx.Err() != nil || !conn.closed || conn.limit != 65536 || sessions.Connected(false, "room", "me") || len(conn.reply) == 0 {
		t.Fatal("session lifecycle")
	}
}

func TestSensitiveFramesRecheckAccess(t *testing.T) {
	room := mt.Rows("chats", bson.M{"id": "room", "ownerUserId": "me"})
	f := mt.New(t, room, mt.Rows("chats"))
	c := service.Chats{Directory: service.Directory{DB: f.DB}, Profile: bson.M{"userId": "me"}}
	s := &scriptedSocket{written: make(chan []byte, 3)}
	if !writeFrame(t.Context(), s, c, "c-case-1", []byte("{}")) || len(f.Commands) != 0 {
		t.Fatal("unexpected lookup")
	}
	if !writeFrame(t.Context(), s, c, "room", []byte(`{"type":"call"}`)) || len(f.Commands) != 1 {
		t.Fatal("call permission")
	}
	c.Restrict = func(context.Context, *mongo.Database, *api.Chat, bson.M) (bool, error) { return false, nil }
	if writeFrame(t.Context(), s, c, "c-case-1", []byte("{}")) || len(f.Commands) != 2 || len(s.written) != 2 {
		t.Fatal("stale session wrote after access loss")
	}
}

func TestIdleSessionStopsOnCancellation(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		offline, stop := context.WithCancel(t.Context())
		stop()
		sessions := service.StartSessions(offline, redis.Client{})
		ctx, cancel := context.WithCancel(t.Context())
		defer cancel()
		conn := &scriptedSocket{sent: true, written: make(chan []byte)}
		go serveSession(ctx, conn, service.Chats{Sessions: sessions}, "room", "u", "chat.test")
		synctest.Wait()
		if !sessions.Connected(false, "room", "u") {
			t.Fatal("missing idle session")
		}
		cancel()
		synctest.Wait()
		if sessions.Connected(false, "room", "u") || conn.reply != nil {
			t.Fatal("idle session did not stop cleanly")
		}
	})
}
