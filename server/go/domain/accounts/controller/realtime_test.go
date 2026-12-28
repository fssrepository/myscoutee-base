package controller

import (
	"encoding/json"
	"net/http/httptest"
	"strings"
	"testing"

	"github.com/fssrepository/myscoutee-base/server/go/domain/accounts/service"
	"go.mongodb.org/mongo-driver/v2/bson"
)

func TestRealtimeTracksPendingChatRequestsSeparately(t *testing.T) {
	var previous string
	for _, tc := range []struct{ pending, blocked int }{{1, 0}, {0, 0}, {0, 1}} {
		pending := tc.pending
		user := bson.M{"userId": "a", "activities": bson.M{"chats": 3}, "contactRequestsPending": pending}
		if tc.blocked > 0 {
			user["blockedUserIds"] = bson.A{"hidden-peer"}
		}
		req := httptest.NewRequest("POST", "/auth/me/realtime/long-poll", strings.NewReader(`{"userId":"a"}`))
		w := httptest.NewRecorder()
		Realtime(w, req, service.Accounts{}, &service.Principal{User: user})
		var response struct {
			Cursor   string
			Counters map[string]any
		}
		if err := json.Unmarshal(w.Body.Bytes(), &response); err != nil {
			t.Fatal(err)
		}
		if response.Cursor == previous || response.Counters["blockedCount"] != float64(tc.blocked) || strings.Contains(w.Body.String(), "hidden-peer") || response.Counters["chats"] != float64(3) || response.Counters["contactRequestsPending"] != float64(pending) {
			t.Fatalf("pending %d, response %s", pending, w.Body.String())
		}
		previous = response.Cursor
	}
}
