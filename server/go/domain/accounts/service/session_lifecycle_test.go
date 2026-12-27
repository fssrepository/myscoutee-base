package service

import (
	"context"
	"errors"
	"strings"
	"testing"

	"github.com/fssrepository/myscoutee-base/server/go/domain/accounts/api"
	"github.com/fssrepository/myscoutee-base/server/go/domain/accounts/document"
	notify "github.com/fssrepository/myscoutee-base/server/go/domain/notifications/api"
	mt "github.com/fssrepository/myscoutee-base/server/go/internal/mongotest"
	"go.mongodb.org/mongo-driver/v2/bson"
)

func TestLoginLimitAndSessionLifecycle(t *testing.T) {
	for _, tc := range []struct {
		name                    string
		demo, existing, blocked bool
		other                   int
		alert                   string
	}{
		{"first", false, false, false, 0, ""}, {"additional", false, false, false, 1, "warning"}, {"limit", false, false, true, 2, "danger"}, {"reconnect", false, true, false, 1, ""}, {"demo", true, false, false, 0, ""},
	} {
		t.Run(tc.name, func(t *testing.T) {
			ctx := t.Context()
			login := Login{UserID: "user", SessionID: "session", AttemptID: "attempt", EmailVerified: true, Provider: "firebase", Address: strings.Repeat("x", 130), Agent: "Firefox/120.0 Linux", AlertPath: "/security"}
			state := document.UserSessionState{UserID: login.UserID, ID: login.UserID}
			for i := range tc.other {
				state.ActiveSessions = append(state.ActiveSessions, document.ActiveSession{SessionID: []string{"a", "b"}[i]})
			}
			if !tc.blocked {
				state.ActiveSessions = append(state.ActiveSessions, document.ActiveSession{SessionID: login.SessionID, EmailVerified: true, MediaTokenHash: "media"})
			}
			stored := mt.Rows(document.UserSessionStateCollection, state)
			replies := []bson.D{mt.Rows(document.UserLoginAuditCollection), mt.Written(1)}
			if !tc.demo {
				replies = append(replies, mt.Written(1))
			}
			if !tc.existing {
				replies = append(replies, mt.Value(nil))
			}
			if tc.blocked {
				replies = append(replies, mt.Value(nil), stored)
			} else {
				replies = append(replies, mt.Value(state))
			}
			replies = append(replies, mt.Written(1))
			if !tc.demo && !tc.blocked {
				replies = append(replies, mt.Written(1), stored, stored, stored, mt.Written(1), stored, mt.Written(1), mt.Written(1), mt.Rows(document.UserSessionStateCollection))
			}
			f := mt.New(t, replies...)
			s := Sessions{DB: f.DB, Demo: tc.demo, Limit: 2}
			var alerts []notify.NotificationIntent
			result, err := s.Register(ctx, login, func(_ context.Context, id string, n notify.NotificationIntent) error {
				if id != "security-login:attempt" || n.RecipientScope != "account" || n.RecipientUserIDs[0] != "user" || n.ClickURL != "/security" {
					t.Error("wrong alert recipient")
				}
				alerts = append(alerts, n)
				return nil
			})
			if err != nil || result.Accepted == tc.blocked || result.ExistingSession != tc.existing || result.ActiveSessionCount != len(state.ActiveSessions) || result.MaxActiveSessions != 2 {
				t.Fatal(result, err)
			}
			if tc.alert == "" && len(alerts) > 0 || tc.alert != "" && (len(alerts) != 1 || alerts[0].Payload["notification_tone"] != tc.alert) {
				t.Fatal(alerts)
			}
			auditIndex := len(f.Commands) - 1
			if !tc.blocked && !tc.demo {
				auditIndex--
			}
			row := f.Commands[auditIndex].Lookup("documents", "0").Document()
			if len(row.Lookup("sourceAddress").StringValue()) != 128 || row.Lookup("outcome").StringValue() != result.Outcome {
				t.Fatal(row)
			}
			if tc.blocked || tc.demo {
				if result.Session != nil {
					t.Fatal("unexpected session")
				}
				return
			}
			if result.Session == nil || result.Session.SessionID != "session" {
				t.Fatal("no session issued")
			}
			token := result.Session.AccessToken
			saved := f.Commands[auditIndex+1].Lookup("updates", "0", "u", "$set").Document()
			if saved.Lookup("activeSessions.$.accessTokenHash").StringValue() != sessionHash(token) || strings.Contains(string(saved), token) {
				t.Fatal("wrong session persistence")
			}
			cred, err := s.Authenticate(ctx, token)
			if err != nil || cred == nil || cred.UserID != "user" || cred.SessionID != "session" || !cred.EmailVerified {
				t.Fatal(cred, err)
			}
			filter := f.Commands[len(f.Commands)-1].Lookup("filter", "activeSessions", "$elemMatch").Document()
			if filter.Lookup("accessTokenHash").StringValue() != sessionHash(token) || filter.Lookup("accessTokenExpiresAt", "$gt").Type == 0 {
				t.Fatal("missing token/expiry guard")
			}
			if ok, err := s.Allowed(ctx, "user", "other"); ok || err != nil {
				t.Fatal(ok, err)
			}
			media, err := s.MediaToken(ctx, "user", "session")
			if err != nil || media == nil || media.Hash != "media" {
				t.Fatal(media, err)
			}
			if ok, err := s.ReplaceMediaToken(ctx, "user", "session", "next"); !ok || err != nil {
				t.Fatal(ok, err)
			}
			if user, err := s.AuthenticateMediaToken(ctx, "user", "next"); err != nil || user != "user" {
				t.Fatal(user, err)
			}
			if err := s.Logout(ctx, "user", "profile", "session"); err != nil {
				t.Fatal(err)
			}
			if f.Commands[len(f.Commands)-1].Lookup("updates", "0", "u", "$pull", "activeSessions", "sessionId").StringValue() != "session" {
				t.Fatal("logout removed other sessions")
			}
			if cred, err := s.Authenticate(ctx, token); err != nil || cred != nil {
				t.Fatal("still active after logout", err)
			}
		})
	}
}
func TestLoginRetryCannotMoveOrResurrectAnAttempt(t *testing.T) {
	audit := document.UserLoginAudit{UserID: "u", SessionID: "one", AttemptID: "same", Outcome: "ACCEPTED"}
	f := mt.New(t, mt.Rows("audits", audit), mt.Rows("audits", audit), mt.Rows("states"), mt.Written(0))
	s := Sessions{DB: f.DB}
	l := Login{UserID: "u", SessionID: "two", AttemptID: "same"}
	if _, err := s.Register(t.Context(), l, nil); !errors.Is(err, ErrLoginIdentity) {
		t.Fatal(err)
	}
	l.SessionID = "one"
	if _, err := s.Register(t.Context(), l, nil); !errors.Is(err, ErrInactive) {
		t.Fatal(err)
	}
	l.AttemptID = "invalid attempt"
	if _, err := s.Register(t.Context(), l, nil); !errors.Is(err, ErrLoginID) {
		t.Fatal(err)
	}
}
func TestDeviceWritesKeepConcurrentRegistrations(t *testing.T) {
	rows := func(devices ...any) bson.D { return loginRows(bson.M{"_id": "u", "devices": bson.A(devices)}) }
	old := bson.D{{Key: "firebaseToken", Value: "old"}, {Key: "deviceId", Value: "one"}}
	other := bson.M{"deviceId": "two", "firebaseToken": "second"}
	f := mt.New(t, rows(old), mt.Written(0), rows(old, other), mt.Written(1))
	devices := Devices{DB: f.DB}
	if err := devices.Register(t.Context(), "u", "one", "new", api.HuaweiPlatform, new(false)); err != nil {
		t.Fatal(err)
	}
	update := f.Commands[3].Lookup("updates", "0").Document()
	previous, _ := bson.Marshal(old)
	if string(update.Lookup("q", "devices", "0").Document()) != string(previous) {
		t.Fatal("device order lost on compare")
	}
	after := update.Lookup("u", "$set", "devices").Array()
	if after.Index(0).Document().Lookup("huaweiToken").StringValue() != "new" || after.Index(0).Document().Lookup("notificationsEnabled").Boolean() || after.Index(1).Document().Lookup("deviceId").StringValue() != "two" {
		t.Fatal(after)
	}
	f = mt.New(t, rows(old, other), rows(old, other), mt.Written(1))
	devices.DB = f.DB
	if err := devices.Remove(t.Context(), "u", "one", "stale"); err != nil || len(f.Commands) != 1 {
		t.Fatal("removed replacement registration", err)
	}
	if err := devices.Remove(t.Context(), "u", "one", "old"); err != nil {
		t.Fatal(err)
	}
	if f.Commands[2].Lookup("updates", "0", "u", "$set", "devices", "0", "deviceId").StringValue() != "two" {
		t.Fatal("unrelated device removed")
	}
	if err := devices.Register(t.Context(), "u", "one", "hms:wrong", "android", nil); !errors.Is(err, api.ErrDestination) {
		t.Fatal(err)
	}
}
func TestInvalidPushCleanupRechecksReplacementToken(t *testing.T) {
	old := bson.M{"firebaseToken": "old", "platform": api.IOSPlatform}
	replacement := bson.M{"firebaseToken": "new", "platform": api.IOSPlatform}
	huawei := bson.M{"huaweiToken": "invalid"}
	devices := func(items ...any) bson.D { return loginRows(bson.M{"_id": "u", "devices": bson.A(items)}) }
	f := mt.New(t, devices(old), mt.Written(0), devices(replacement), devices(huawei, replacement), mt.Written(1))
	d := Devices{DB: f.DB}
	removed, changed, err := d.RemoveInvalid(t.Context(), []string{"first", "second"}, map[string]bool{"ios:old": true, "hms:invalid": true})
	if err != nil || removed != 1 || changed != 1 || len(f.Commands) != 5 || f.Commands[4].Lookup("updates", "0", "u", "$set", "devices", "0", "firebaseToken").StringValue() != "new" {
		t.Fatal(removed, changed, err)
	}
}
func TestLoginAuditAndSessionWriteRaces(t *testing.T) {
	l := Login{UserID: "member", SessionID: "device", AttemptID: "one"}
	audit := document.UserLoginAudit{UserID: l.UserID, SessionID: l.SessionID, AttemptID: l.AttemptID, Outcome: "ACCEPTED"}
	state := document.UserSessionState{UserID: l.UserID, ActiveSessions: []document.ActiveSession{{SessionID: l.SessionID}}}
	none := mt.Rows(document.UserLoginAuditCollection)
	same := mt.Rows(document.UserLoginAuditCollection, audit)
	otherUser, otherDevice := audit, audit
	otherUser.UserID = "other"
	otherDevice.SessionID = "another"
	duplicate := bson.D{{Key: "ok", Value: 0}, {Key: "code", Value: 11000}, {Key: "errmsg", Value: "duplicate key"}}
	for _, tc := range []struct {
		name        string
		afterInsert bson.D
		want        error
	}{
		{"same attempt", same, nil},
		{"different user", mt.Rows(document.UserLoginAuditCollection, otherUser), ErrLoginIdentity},
		{"different session", mt.Rows(document.UserLoginAuditCollection, otherDevice), ErrLoginIdentity},
		{"audit missing", none, ErrLoginIdentity},
	} {
		t.Run(tc.name, func(t *testing.T) {
			f := mt.New(t, none, duplicate, mt.Value(nil), mt.Value(state), duplicate, tc.afterInsert)
			s := Sessions{DB: f.DB, Demo: true, Limit: 2}
			result, err := s.Register(t.Context(), l, nil)
			if !errors.Is(err, tc.want) || result.Accepted != (tc.want == nil) || len(f.Commands) != 6 {
				t.Fatalf("accepted %v, commands %d, error %v", result.Accepted, len(f.Commands), err)
			}
		})
	}
	t.Run("another worker already registered this device", func(t *testing.T) {
		f := mt.New(t, none, mt.Written(1), mt.Value(nil), mt.Value(nil), mt.Rows(document.UserSessionStateCollection, state), mt.Written(1))
		s := Sessions{DB: f.DB, Demo: true, Limit: -1}
		got, err := s.Register(t.Context(), l, nil)
		if err != nil || !got.Accepted || !got.ExistingSession || got.ActiveSessionCount != 1 {
			t.Fatalf("reloaded device: %+v, %v", got, err)
		}
	})
	for _, tc := range []struct {
		name    string
		replies []bson.D
	}{
		{"audit unavailable", []bson.D{mt.Failure()}},
		{"previous attempt state", []bson.D{same, mt.Failure()}},
		{"initial state", []bson.D{none, mt.Failure()}},
		{"expiry", []bson.D{none, mt.Written(1), mt.Failure()}},
		{"refresh device", []bson.D{none, mt.Written(1), mt.Written(1), mt.Failure()}},
		{"new device", []bson.D{none, mt.Written(1), mt.Written(1), mt.Value(nil), mt.Failure()}},
		{"unavailable after race", []bson.D{none, mt.Written(1), mt.Written(1), mt.Value(nil), mt.Value(nil), mt.Failure()}},
		{"unlimited still requires registration", []bson.D{none, mt.Written(1), mt.Written(1), mt.Value(nil), mt.Value(nil), mt.Rows(document.UserSessionStateCollection)}},
		{"save audit", []bson.D{none, mt.Written(1), mt.Written(1), mt.Value(state), mt.Failure()}},
		{"reload winning audit", []bson.D{none, mt.Written(1), mt.Written(1), mt.Value(state), duplicate, mt.Failure()}},
		{"session issuance", []bson.D{same, mt.Rows(document.UserSessionStateCollection, state), mt.Failure()}},
	} {
		t.Run(tc.name, func(t *testing.T) {
			f := mt.New(t, tc.replies...)
			s := Sessions{DB: f.DB, Limit: -1}
			got, err := s.Register(t.Context(), l, nil)
			if err == nil || got.Session != nil || len(f.Commands) != len(tc.replies) {
				t.Fatalf("session issued %v, commands %d, error %v", got.Session != nil, len(f.Commands), err)
			}
		})
	}
}

func TestLoginAlertFailureDoesNotIssueSession(t *testing.T) {
	l := Login{UserID: "member", SessionID: "device", AttemptID: "a"}
	state := document.UserSessionState{UserID: l.UserID, ActiveSessions: []document.ActiveSession{{SessionID: "previous"}, {SessionID: l.SessionID}}}
	f := mt.New(t, mt.Rows(document.UserLoginAuditCollection), mt.Written(1), mt.Written(1), mt.Value(nil), mt.Value(state), mt.Written(1))
	failed := errors.New("notification failed")
	got, err := (Sessions{DB: f.DB, Limit: 2}).Register(t.Context(), l, func(_ context.Context, id string, n notify.NotificationIntent) error {
		if id != "security-login:a" || n.Payload["loginOutcome"] != "ACCEPTED" || n.Payload["notification_tone"] != "warning" {
			t.Errorf("unexpected warning: %+v", n)
		}
		return failed
	})
	if !errors.Is(err, failed) || got.Session != nil || len(f.Commands) != 6 {
		t.Fatalf("issued session %t, error %v", got.Session != nil, err)
	}
}

func TestSessionCleanupAndMediaChecksWithoutAnActiveDevice(t *testing.T) {
	ctx := t.Context()
	empty := mt.Rows(document.UserSessionStateCollection)
	f := mt.New(t, mt.Failure(), mt.Written(1), empty, mt.Failure(), empty, mt.Failure())
	s := Sessions{DB: f.DB, Demo: true}
	if err := s.Logout(ctx, "member", "profile", "device"); err == nil {
		t.Error("failed session action ignored")
	}
	if err := s.Logout(ctx, "member", "profile", "invalid device"); err != nil || len(f.Commands) != 2 {
		t.Fatal("invalid id reached session removal")
	}
	for _, wantErr := range []bool{false, true} {
		if got, err := s.MediaToken(ctx, "member", "device"); got != nil || (err != nil) != wantErr {
			t.Fatalf("media lookup: %v, %v", got, err)
		}
	}
	for _, wantErr := range []bool{false, true} {
		if got, err := s.AuthenticateMediaToken(ctx, "member", "unused"); got != "" || (err != nil) != wantErr {
			t.Fatalf("media identity: %q, %v", got, err)
		}
	}
	if f.Commands[4].Lookup("filter", "activeSessions", "$elemMatch", "accessTokenExpiresAt").Type != 0 {
		t.Fatal("demo media used a live credential expiry")
	}
}
