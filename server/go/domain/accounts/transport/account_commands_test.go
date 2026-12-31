package transport

import (
	"bytes"
	"encoding/json"
	"errors"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"

	"github.com/fssrepository/myscoutee-base/server/go/common/bootstrap"
	support "github.com/fssrepository/myscoutee-base/server/go/common/transport"
	mt "github.com/fssrepository/myscoutee-base/server/go/internal/mongotest"
	"github.com/fssrepository/myscoutee-base/server/go/internal/testhttp"
	"go.mongodb.org/mongo-driver/v2/bson"
)

func accountRequest(t *testing.T, path, token string, body any) *http.Request {
	t.Helper()
	data, err := json.Marshal(body)
	if err != nil {
		t.Fatal(err)
	}
	r := httptest.NewRequestWithContext(t.Context(), "POST", path, bytes.NewReader(data))
	r.Header.Set("Authorization", "Bearer "+token)
	r.Header.Set("Content-Type", "application/json")
	r.Header.Set(support.ModeHeader, string(support.Real))
	return r
}

func accountStatus(t *testing.T, h http.Handler, r *http.Request, want int) *httptest.ResponseRecorder {
	t.Helper()
	w := httptest.NewRecorder()
	h.ServeHTTP(w, r)
	if w.Code != want {
		t.Fatalf("%s %s: got %d, want %d", r.Method, r.URL.Path, w.Code, want)
	}
	return w
}

func TestConsentOwnerValidatesBeforeStorage(t *testing.T) {
	token := strings.Repeat("c", 43)
	t.Setenv("MYSCOUTEE_REMOTE_ACCOUNT_CONSENTS_COMMAND_TOKEN", token)
	db := mt.New(t, mt.Rows("privacyConsents"), mt.Failure())
	mux := http.NewServeMux()
	if err := RegisterConsents(mux, bootstrap.Databases{Real: db.DB}); err != nil {
		t.Fatal(err)
	}
	q := consentCommand{Scope: support.JobScope{Active: new(false)}, UserID: "u", RevisionID: "revision", Version: new(int32(1))}
	for name, change := range map[string]func(*consentCommand){
		"missing user":     func(v *consentCommand) { v.UserID = " " },
		"scope":            func(v *consentCommand) { v.Scope = support.JobScope{} },
		"revision length":  func(v *consentCommand) { v.RevisionID = strings.Repeat("x", 513) },
		"revision missing": func(v *consentCommand) { v.RevisionID = " " },
		"version":          func(v *consentCommand) { v.Version = nil },
		"section count":    func(v *consentCommand) { v.Optional = make([]string, 4097) },
		"section length":   func(v *consentCommand) { v.Optional = []string{strings.Repeat("x", 513)} },
		"source":           func(v *consentCommand) { v.Source = strings.Repeat("x", 8193) },
	} {
		t.Run(name, func(t *testing.T) {
			bad := q
			change(&bad)
			accountStatus(t, mux, accountRequest(t, consentsPath+"record", token, bad), 400)
		})
	}
	if len(db.Commands) != 0 {
		t.Fatal("invalid request reached storage")
	}
	w := accountStatus(t, mux, accountRequest(t, consentsPath+"latest", token, q), 200)
	var result consentResult
	if json.Unmarshal(w.Body.Bytes(), &result) != nil || !result.Resolved || result.Value != nil {
		t.Fatal("missing consent must resolve to null")
	}
	accountStatus(t, mux, accountRequest(t, consentsPath+"latest", token, q), 503)
}

func TestNotificationOwnerRejectsIncompleteCommands(t *testing.T) {
	token := strings.Repeat("n", 43)
	t.Setenv("MYSCOUTEE_REMOTE_ACCOUNT_NOTIFICATIONS_COMMAND_TOKEN", token)
	db := mt.New(t)
	mux := http.NewServeMux()
	if err := RegisterNotifications(mux, bootstrap.Databases{Real: db.DB}); err != nil {
		t.Fatal(err)
	}
	many := make([]string, 4097)
	one := []string{"u"}
	for _, tc := range []struct {
		op string
		q  notificationCommand
	}{
		{"muted", notificationCommand{}}, {"set-muted", notificationCommand{}}, {"set-muted", notificationCommand{AccountID: "u"}},
		{"increment-unread-counter", notificationCommand{}}, {"increment-unread-counter", notificationCommand{AccountID: "u"}},
		{"recipients", notificationCommand{}}, {"senders", notificationCommand{IDs: many}}, {"recipients", notificationCommand{IDs: []string{" "}}},
		{"remove-invalid-push-tokens", notificationCommand{}},
		{"remove-invalid-push-tokens", notificationCommand{AccountIDs: many}},
		{"remove-invalid-push-tokens", notificationCommand{AccountIDs: []string{" "}}},
		{"remove-invalid-push-tokens", notificationCommand{AccountIDs: one}},
		{"remove-invalid-push-tokens", notificationCommand{AccountIDs: one, InvalidTokens: many}},
		{"remove-invalid-push-tokens", notificationCommand{AccountIDs: one, InvalidTokens: []string{" "}}},
		{"remove-invalid-push-tokens", notificationCommand{AccountIDs: one, InvalidTokens: []string{strings.Repeat("t", 8193)}}},
	} {
		tc.q.Scope.Active = new(false)
		accountStatus(t, mux, accountRequest(t, notificationRoot+tc.op, token, tc.q), 400)
	}
	accountStatus(t, mux, accountRequest(t, notificationRoot+"muted", token, notificationCommand{ID: "u"}), 400)
	if len(db.Commands) != 0 {
		t.Fatal("invalid request reached storage")
	}
}

func TestAccountClientReplies(t *testing.T) {
	ctx := t.Context()
	ids := []string{"user"}
	const consentReply = `{"resolved":true,"value":{"id":"recorded","userId":"u","revisionId":"r","revisionVersion":1,"acceptedAtIso":"2026-07-28T00:00:00Z"}}`
	for _, body := range []string{"{}", `{"resolved":true}`, consentReply} {
		available := true
		c := accountClient(t, "https://accounts.test", strings.Repeat("x", 43)).WithTransport(testhttp.Transport(func(*http.Request) (*http.Response, error) {
			if !available {
				return nil, errors.New("offline")
			}
			return testhttp.JSON(200, body), nil
		}))
		if body == consentReply {
			client := RemoteConsents{c.For(false)}
			latest, err := client.ForRevisionOrLatest(ctx, "u", "new")
			if err != nil || latest == nil || latest.RevisionID != "r" {
				t.Fatal(latest, err)
			}
			saved, err := client.Record(ctx, "u", "r", 1, nil, "test")
			if err != nil || saved == nil || saved.ID != "recorded" || saved.UserID != "u" || saved.AcceptedAtISO == "" || saved.RevisionVersion == nil || *saved.RevisionVersion != 1 {
				t.Fatal(saved, err)
			}
			continue
		}
		n := RemoteNotifications{c.For(false)}
		consents := RemoteConsents{c.For(false)}
		check := func(err error) {
			t.Helper()
			if !errors.Is(err, support.ErrInvalid) {
				t.Fatalf("expected invalid reply, got %v", err)
			}
		}
		_, err := consents.Record(ctx, "u", "r", 1, nil, "test")
		check(err)
		_, err = n.Recipients(ctx, ids)
		check(err)
		_, err = n.Senders(ctx, ids)
		check(err)
		_, err = n.Muted(ctx, "u")
		check(err)
		check(n.SetMuted(ctx, "u", true))
		available = false
		if _, err = consents.ForRevisionOrLatest(ctx, "u", "r"); err == nil {
			t.Fatal("unavailable consent")
		}
		if _, err = n.Senders(ctx, ids); err == nil {
			t.Error("unavailable senders")
		}
		if _, err = n.Muted(ctx, "u"); err == nil {
			t.Error("unavailable muted state")
		}
		if err = n.SetMuted(ctx, "u", true); err == nil {
			t.Error("unavailable write")
		}
	}
}

func TestEmptyNotificationOperationsSkipTransport(t *testing.T) {
	ctx := t.Context()
	n := RemoteNotifications{}
	if v, err := n.Recipients(ctx, nil); err != nil || v != nil {
		t.Fatal(v, err)
	}
	if v, err := n.Senders(ctx, nil); err != nil || v != nil {
		t.Fatal(v, err)
	}
	for _, ids := range [][]string{nil, {"u"}} {
		v, err := n.RemoveInvalidPushTokens(ctx, ids, nil)
		if err != nil || v == nil || v.ChangedUsers != 0 || v.RemovedTokens != 0 {
			t.Fatal(v, err)
		}
	}
	if err := n.IncrementUnreadCounter(ctx, "u", 0); err != nil {
		t.Fatal(err)
	}
}

func accountReplies(t *testing.T) (*mt.Fixture, *mt.Fixture) {
	t.Helper()
	row := bson.M{"_id": "row", "userId": "u", "name": "Ada", "images": bson.A{"", "photo"}, "notificationPreferences": bson.M{"muted": true}, "locationCoordinates": bson.M{"latitude": 1.0, "longitude": 2}, "devices": bson.A{bson.M{"deviceId": "phone", "firebaseToken": "token", "platform": "ios-native", "notificationsEnabled": true}}}
	users := mt.Rows("users", row)
	consent := mt.Rows("privacyConsents", bson.M{"_id": "old", "revisionId": "earlier", "userId": "u"})
	real := mt.New(t, mt.Rows("privacyConsents"), consent, mt.Rows("privacyConsents"), mt.Written(1))
	demo := mt.New(t, users, users, users, mt.Written(1), mt.Written(1), users, mt.Written(1))

	return real, demo
}

func TestAccountCommandsUseSelectedStorage(t *testing.T) {
	token := strings.Repeat("x", 43)
	t.Setenv("MYSCOUTEE_REMOTE_ACCOUNT_CONSENTS_COMMAND_TOKEN", token)
	t.Setenv("MYSCOUTEE_REMOTE_ACCOUNT_NOTIFICATIONS_COMMAND_TOKEN", token)
	real, demo := accountReplies(t)
	mux := http.NewServeMux()
	db := bootstrap.Databases{Real: real.DB, Demo: demo.DB}
	if err := RegisterConsents(mux, db); err != nil {
		t.Fatal(err)
	}
	if err := RegisterNotifications(mux, db); err != nil {
		t.Fatal(err)
	}
	scope := support.JobScope{Active: new(false)}
	for _, op := range []string{"revision", "record"} {
		q := consentCommand{Scope: scope, UserID: "u", RevisionID: "new", Version: new(int32(3)), Optional: []string{"optional"}, Source: "settings"}
		w := accountStatus(t, mux, accountRequest(t, consentsPath+op, token, q), 200)
		var reply consentResult
		if json.Unmarshal(w.Body.Bytes(), &reply) != nil || !reply.Resolved || reply.Value == nil || reply.Value.UserID != "u" {
			t.Fatal(w.Body)
		}
		if op == "revision" && reply.Value.RevisionID != "earlier" || op == "record" && (reply.Value.RevisionVersion == nil || *reply.Value.RevisionVersion != 3 || reply.Value.ID == "old") {
			t.Fatal(w.Body)
		}
	}
	for _, tc := range []struct {
		op   string
		q    notificationCommand
		want string
	}{
		{"recipients", notificationCommand{IDs: []string{"u"}}, "ios:token"},
		{"senders", notificationCommand{IDs: []string{"u"}}, "photo"},
		{"muted", notificationCommand{ID: "u"}, `"value":true`},
		{"set-muted", notificationCommand{AccountID: "u", Muted: new(false)}, `"completed":true`},
		{"increment-unread-counter", notificationCommand{AccountID: "u", Delta: new(int32(-1))}, `"completed":true`},
		{"remove-invalid-push-tokens", notificationCommand{AccountIDs: []string{"u"}, InvalidTokens: []string{"ios:token"}}, `"removedTokens":1`},
	} {
		tc.q.Scope = scope
		req := accountRequest(t, notificationRoot+tc.op, token, tc.q)
		req.Header.Set(support.ModeHeader, string(support.Demo))
		if w := accountStatus(t, mux, req, 200); !strings.Contains(w.Body.String(), tc.want) {
			t.Fatal(tc.op, w.Body)
		}
	}
	if len(real.Commands) != 4 || len(demo.Commands) != 7 || demo.Commands[4].Lookup("updates", "0", "u", "$inc", "activities.notifications").AsInt64() != -1 {
		t.Fatal("wrong DB or delta")
	}
}

func TestAccountCommandsRejectUnconfiguredOrUnknownOperations(t *testing.T) {
	t.Setenv("MYSCOUTEE_REMOTE_ACCOUNT_CONSENTS_COMMAND_TOKEN", "")
	t.Setenv("MYSCOUTEE_REMOTE_ACCOUNT_NOTIFICATIONS_COMMAND_TOKEN", "")
	if RegisterConsents(http.NewServeMux(), bootstrap.Databases{}) == nil || RegisterNotifications(http.NewServeMux(), bootstrap.Databases{}) == nil {
		t.Fatal("unprotected owner")
	}
	if _, err := notificationHandler("unknown")(t.Context(), nil, notificationCommand{Scope: support.JobScope{Active: new(false)}}); !errors.Is(err, support.ErrInvalid) {
		t.Fatal(err)
	}
}
