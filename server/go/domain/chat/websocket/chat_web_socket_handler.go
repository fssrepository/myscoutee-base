package websocket

import (
	"bytes"
	"context"
	"net/http"
	"os"
	"strings"
	"time"

	"github.com/coder/websocket"

	"github.com/fssrepository/myscoutee-base/server/go/domain/chat/mapper"
	"github.com/fssrepository/myscoutee-base/server/go/domain/chat/service"
)

func Origins() []string {
	raw := os.Getenv("WEBSOCKET_ALLOWED_ORIGIN_PATTERNS")
	if raw == "" {
		raw = "http://localhost,http://localhost:4200,https://localhost,https://localhost:4200"
		if os.Getenv("SPRING_PROFILES_ACTIVE") == "prod" {
			raw = "https://localhost,https://127.0.0.1,http://localhost:8080,http://127.0.0.1:8080"
		}
	}
	return strings.FieldsFunc(raw, func(r rune) bool { return r == ',' || r == ';' || r == ' ' })
}

func Serve(parent context.Context, w http.ResponseWriter, r *http.Request, chats service.Chats) {
	serve(parent, w, r, chats, func(w http.ResponseWriter, r *http.Request, options *websocket.AcceptOptions) (chatConnection, error) {
		return websocket.Accept(w, r, options)
	})
}

type chatConnection interface {
	chatSocket
	SetReadLimit(int64)
	CloseNow() error
}

func serve(parent context.Context, w http.ResponseWriter, r *http.Request, chats service.Chats, accept func(http.ResponseWriter, *http.Request, *websocket.AcceptOptions) (chatConnection, error)) {
	attrs, ok := Handshake(r)
	if !ok {
		w.WriteHeader(400)
		return
	}
	id := attrs["chatId"]
	snapshot, status := chats.Require(r.Context(), id)
	if status != 200 {
		w.WriteHeader(status)
		return
	}
	conn, err := accept(w, r, &websocket.AcceptOptions{OriginPatterns: Origins()})
	if err != nil {
		return
	}
	defer conn.CloseNow()
	conn.SetReadLimit(65536)
	serveSession(parent, conn, chats, id, mapper.Text(snapshot.Actor, "userId"), r.Host)
}

type chatSocket interface {
	Read(context.Context) (websocket.MessageType, []byte, error)
	Write(context.Context, websocket.MessageType, []byte) error
}

func serveSession(parent context.Context, conn chatSocket, chats service.Chats, id, user, host string) {
	ctx, cancel := context.WithCancel(parent)
	defer cancel()
	session := chats.Sessions.Register(chats.Demo, id, user, cancel)
	session.Host = host
	defer chats.Sessions.Unregister(session)
	go func() {
		defer cancel()
		for {
			select {
			case <-ctx.Done():
				return
			case payload := <-session.Messages():
				if !writeFrame(ctx, conn, chats, id, payload) {
					return
				}
			}
		}
	}()
	for {
		typ, data, err := conn.Read(ctx)
		if err != nil || typ != websocket.MessageText {
			return
		}
		op, stop := context.WithTimeout(ctx, 15*time.Second)
		chats.SocketRequest(op, session, data)
		stop()
	}
}

func writeFrame(ctx context.Context, conn chatSocket, chats service.Chats, id string, payload []byte) bool {
	write, stop := context.WithTimeout(ctx, 10*time.Second)
	defer stop()
	if (strings.HasPrefix(id, "c-case-") && chats.Restrict != nil) || bytes.Contains(payload, []byte(`"type":"call"`)) {
		if _, status := chats.Require(write, id); status != 200 {
			return false
		}
	}
	return conn.Write(write, websocket.MessageText, payload) == nil
}
