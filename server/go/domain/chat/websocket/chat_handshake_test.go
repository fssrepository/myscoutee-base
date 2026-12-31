package websocket

import (
	"maps"
	"net/http/httptest"
	"slices"
	"testing"

	"github.com/fssrepository/myscoutee-base/server/go/domain/chat/service"
	mt "github.com/fssrepository/myscoutee-base/server/go/internal/mongotest"
	"go.mongodb.org/mongo-driver/v2/bson"
)

func TestHandshakePreservesChatAndAdminSession(t *testing.T) {
	for _, tc := range []struct {
		path, header string
		want         map[string]string
	}{
		{"/api/admin/notifications/ws?userId=work-admin&sessionKind=demo", "real", map[string]string{"userId": "work-admin", "sessionKind": "demo"}},
		{"/api/activities/chats/ws?chatId=event%3Aone+two&userId=alice", "demo", map[string]string{"userId": "alice", "sessionKind": "demo", "chatId": "event:one+two"}},
		{"/activities/chats/ws?chatId=room", "", map[string]string{"chatId": "room"}},
		{"/activities/chats/ws?chatId=%20", "", nil},
		{"/activities/chats/ws?chatId=%zz", "", nil},
	} {
		r := httptest.NewRequest("GET", tc.path, nil)
		r.Header.Set("X-App-Session-Kind", tc.header)
		if attrs, ok := Handshake(r); ok != (tc.want != nil) || !maps.Equal(attrs, tc.want) {
			t.Error(tc.path, attrs, ok)
		}
	}
}
func TestSocketOrigins(t *testing.T) {
	t.Setenv("WEBSOCKET_ALLOWED_ORIGIN_PATTERNS", "")
	t.Setenv("SPRING_PROFILES_ACTIVE", "dev")
	if !slices.Contains(Origins(), "http://localhost:4200") {
		t.Fatal(Origins())
	}
	t.Setenv("SPRING_PROFILES_ACTIVE", "prod")
	if slices.Contains(Origins(), "http://localhost:4200") || !slices.Contains(Origins(), "https://localhost") {
		t.Fatal(Origins())
	}
	t.Setenv("WEBSOCKET_ALLOWED_ORIGIN_PATTERNS", "a, b;c d")
	if !slices.Equal(Origins(), []string{"a", "b", "c", "d"}) {
		t.Fatal(Origins())
	}
}

func TestChatSocketRequiresRoomBeforeUpgrade(t *testing.T) {
	db := mt.New(t, mt.Rows("chats"), mt.Rows("chats", bson.M{"id": "room", "ownerUserId": "u"}))
	chats := service.Chats{Directory: service.Directory{DB: db.DB}, Profile: bson.M{"userId": "u"}}
	for _, tc := range []struct {
		query  string
		status int
	}{{"", 400}, {"?chatId=absent", 404}, {"?chatId=room", 426}} {
		w := httptest.NewRecorder()
		Serve(t.Context(), w, httptest.NewRequest("GET", "/activities/chats/ws"+tc.query, nil), chats)
		if w.Code != tc.status {
			t.Error(tc.query, w.Code)
		}
	}
}
