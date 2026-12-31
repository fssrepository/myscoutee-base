package transport

import (
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	"github.com/fssrepository/myscoutee-base/server/go/common/transport"
)

func TestDeliveryUsesAccountOwner(t *testing.T) {
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		var cmd notificationCommand
		if json.NewDecoder(r.Body).Decode(&cmd) != nil || !cmd.Scope.Valid() {
			w.WriteHeader(400)
			return
		}
		mode := r.Header.Get(transport.ModeHeader)
		w.Header().Set("Content-Type", "application/json")
		switch r.URL.Path {
		case notificationRoot + "muted":
			if cmd.ID != mode {
				w.WriteHeader(400)
				return
			}
			w.Write([]byte(`{"value":true}`))
		case notificationRoot + "set-muted":
			if cmd.AccountID != mode || cmd.Muted == nil || *cmd.Muted {
				w.WriteHeader(400)
				return
			}
			w.Write([]byte(`{"completed":true}`))
		case notificationRoot + "senders":
			if len(cmd.IDs) != 1 || cmd.IDs[0] != mode {
				w.WriteHeader(400)
				return
			}
			w.Write([]byte(`{"values":[{"userId":"fixture","avatarUrl":"photo"}]}`))
		case notificationRoot + "recipients":
			if len(cmd.IDs) != 1 || cmd.IDs[0] != mode {
				w.WriteHeader(400)
				return
			}
			w.Write([]byte(`{"values":[{"userId":"fixture","hasDeliveryLocation":true,"devices":[{"deviceId":"phone","token":"ios:old","enabled":true}]}]}`))
		case notificationRoot + "increment-unread-counter":
			if cmd.AccountID != mode || cmd.Delta == nil || (*cmd.Delta != 1 && *cmd.Delta != -1) {
				w.WriteHeader(400)
				return
			}
			w.Write([]byte(`{"completed":true}`))
		case notificationRoot + "remove-invalid-push-tokens":
			if len(cmd.AccountIDs) != 1 || cmd.AccountIDs[0] != mode || len(cmd.InvalidTokens) != 1 || cmd.InvalidTokens[0] != "ios:old" {
				w.WriteHeader(400)
				return
			}
			w.Write([]byte(`{"removedTokens":1,"changedUsers":1}`))
		default:
			w.WriteHeader(404)
		}
	}))
	defer server.Close()
	c, err := transport.NewClient(server.URL, strings.Repeat("x", 43), true, time.Second, time.Second)
	if err != nil {
		t.Fatal(err)
	}
	defer c.Close()
	ctx := context.Background()
	for _, mode := range []string{"REAL", "DEMO"} {
		r := RemoteNotifications{c.For(mode == "DEMO")}
		if muted, err := r.Muted(ctx, mode); err != nil || !muted {
			t.Fatal(muted, err)
		}
		if err := r.SetMuted(ctx, mode, false); err != nil {
			t.Fatal(err)
		}
		if senders, err := r.Senders(ctx, []string{mode}); err != nil || len(senders) != 1 || senders[0].AvatarURL != "photo" {
			t.Fatal(senders, err)
		}
		rows, err := r.Recipients(ctx, []string{mode})
		if err != nil || len(rows) != 1 || !rows[0].HasDeliveryLocation || len(rows[0].Devices) != 1 || rows[0].Devices[0].Token != "ios:old" {
			t.Fatal("device lookup", err)
		}
		for _, delta := range []int32{1, -1} {
			if err := r.IncrementUnreadCounter(ctx, mode, delta); err != nil {
				t.Fatal("counter", err)
			}
		}
		result, err := r.RemoveInvalidPushTokens(ctx, []string{mode}, map[string]bool{"ios:old": true})
		if err != nil || result.RemovedTokens != 1 || result.ChangedUsers != 1 {
			t.Fatal("cleanup", err)
		}
	}
	server.Close()
	if _, err := (RemoteNotifications{c.For(true)}).Recipients(ctx, []string{"DEMO"}); err == nil {
		t.Fatal("unavailable account owner treated as empty")
	}
}
