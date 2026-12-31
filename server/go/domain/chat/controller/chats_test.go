package controller

import (
	"context"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"

	"go.mongodb.org/mongo-driver/v2/bson"

	"github.com/fssrepository/myscoutee-base/server/go/common/redis"
	"github.com/fssrepository/myscoutee-base/server/go/domain/chat/api"
	"github.com/fssrepository/myscoutee-base/server/go/domain/chat/service"
	"github.com/fssrepository/myscoutee-base/server/go/internal/accounttest"
	mt "github.com/fssrepository/myscoutee-base/server/go/internal/mongotest"
)

func TestChatRouteValidationAndActorScope(t *testing.T) {
	queries := []struct{ method, path string }{
		{"GET", "/by-id/room?userId=other"},
		{"GET", "/room/messages?userId=other&limit=5"},
		{"GET", "/room/messages?userId=other"},
		{"GET", "/room/members/page?userId=other"},
		{"GET", "/room/header-sync?userId=other&knownRevision=3"},
		{"GET", "/room/header-sync?userId=other"},
		{"POST", "/room/leave"},
		{"POST", "/room/messages/item/delete"},
	}
	replies := []bson.D{mt.Rows(api.ChatCollection), mt.Rows(api.ChatCollection)}
	for range queries {
		replies = append(replies, mt.Failure())
	}
	auth, f := accounttest.New(t, replies...)
	mux := http.NewServeMux()
	// Stop the stream subscriber before registration. HTTP requests have their own context.
	ctx, cancel := context.WithCancel(t.Context())
	cancel()
	client := redis.New("127.0.0.1:0")
	if err := client.Close(); err != nil {
		t.Fatal(err)
	}
	state := RegisterChats(ctx, mux, auth, client, service.Presentation{})
	if state.Connected(false, "room", "member") {
		t.Fatal("unexpected session")
	}
	for _, tc := range []struct {
		method, path, body string
		status             int
	}{
		{"GET", "", "", 400},
		{"GET", "/ws", "", 400},
		{"GET", "/page?userId=member&limit=1.5", "", 400},
		{"GET", "/page?userId=member&pendingOnly=invalid", "", 400},
		{"GET", "/room/members/page?userId=member&adminServiceOnly=unknown", "", 400},
		{"GET", "/room/messages?userId=member&limit=2147483648", "", 400},
		{"GET", "/room/header-sync?userId=member&knownRevision=fail", "", 400},
		{"GET", "/unknown?userId=member", "", 404},
		{"GET", "/room/unknown?userId=member", "", 404},
		{"GET", "/page?userId=member&contextFilter=service&adminServiceOnly=true", "", 403},
		{"POST", "/contact", `{"targetUserId":"other"} {}`, 400},
		{"POST", "/room/messages", `{"text":"hello"} {}`, 400},
		{"POST", "/contact", "{", 400},
		{"POST", "/contact", `{"targetUserId":"member"}`, 400},
		{"POST", "/room/messages", "{", 400},
		{"POST", "/room/messages", "{}", 400},
		{"POST", "/room/messages/item/send", "{}", 404},
		{"POST", "/room/messages/item/unknown", "{}", 404},
		{"POST", "/room/messages/item/edit", "{}", 400},
	} {
		w := httptest.NewRecorder()
		mux.ServeHTTP(w, accounttest.Member(tc.method, "/activities/chats"+tc.path, tc.body))
		if w.Code != tc.status {
			t.Errorf("%s %s got %d, want %d", tc.method, tc.path, w.Code, tc.status)
		}
	}
	if len(f.Commands) != 1 {
		t.Fatal("validation accessed chat data")
	}
	for _, path := range []string{"?userId=other", "/page?userId=other&contextFilter=contacts&limit=8&pendingOnly=false&adminServiceOnly=false"} {
		w := httptest.NewRecorder()
		mux.ServeHTTP(w, accounttest.Member("GET", "/activities/chats"+path, ""))
		body := strings.TrimSpace(w.Body.String())
		if w.Code != 200 || (path[0] == '?' && body != "[]") || (path[0] == '/' && !strings.Contains(body, `"items":[]`)) {
			t.Fatal(path, w.Code, body)
		}
		cmd := f.Commands[len(f.Commands)-1]
		if cmd.Lookup("filter", "ownerUserId").StringValue() != "member" {
			t.Fatal("query parameter overrode actor")
		}
		if path[0] == '/' && (cmd.Lookup("filter", "channelType").StringValue() != "contact" || cmd.Lookup("limit").AsInt64() != 8) {
			t.Fatal(cmd)
		}
	}

	for i, tc := range queries {
		w := httptest.NewRecorder()
		mux.ServeHTTP(w, accounttest.Member(tc.method, "/activities/chats"+tc.path, ""))
		if w.Code != 503 || len(f.Commands) != 4+i {
			t.Fatalf("%s: %d, commands %d", tc.path, w.Code, len(f.Commands))
		}
		cmd := f.Commands[len(f.Commands)-1]
		owner := cmd.Lookup("filter", "ownerUserId")
		if owner.Type != 0 && owner.StringValue() != "member" || cmd.Lookup("filter", "id").StringValue() != "room" {
			t.Fatal(cmd)
		}
	}
}

func TestClientStateDoesNotStartSubscriber(t *testing.T) {
	auth, _ := accounttest.New(t)
	state := ClientState(auth, redis.Client{}, service.Presentation{})
	if state.Connected(true, "room", "member") {
		t.Fatal("unexpected connection")
	}
}
