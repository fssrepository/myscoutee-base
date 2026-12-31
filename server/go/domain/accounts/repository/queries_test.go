package repository

import (
	"testing"

	mt "github.com/fssrepository/myscoutee-base/server/go/internal/mongotest"
	"go.mongodb.org/mongo-driver/v2/bson"
)

func TestFriendshipAndAuditQueries(t *testing.T) {
	ctx := t.Context()
	f := mt.New(t, mt.Rows("friends", bson.M{}), mt.Rows("logins"), mt.Rows("actions"))
	if rows, err := RelevantFriendships(ctx, f.DB, []string{"u"}); err != nil || len(rows) != 1 {
		t.Fatal(rows, err)
	}
	filter := f.Commands[0].Lookup("filter", "$or").Array()
	if filter.Index(0).Document().Lookup("leftUserId", "$in", "0").StringValue() != "u" || filter.Index(1).Document().Lookup("rightUserId", "$in", "0").StringValue() != "u" {
		t.Fatal(filter)
	}
	if _, err := LoginAudits(ctx, f.DB, "u"); err != nil {
		t.Fatal(err)
	}
	if _, err := SessionActions(ctx, f.DB, "u"); err != nil {
		t.Fatal(err)
	}
	if f.Commands[1].Lookup("sort", "attemptedAtIso").AsInt64() != 1 || f.Commands[2].Lookup("sort", "createdDate").AsInt64() != -1 {
		t.Fatal(f.Commands)
	}
	for _, cmd := range f.Commands[1:] {
		if cmd.Lookup("filter", "userId").StringValue() != "u" {
			t.Fatal(cmd)
		}
	}
}

func TestProfileLookupsAndMalformedDevices(t *testing.T) {
	ctx := t.Context()
	f := mt.New(t, mt.Rows("users", bson.M{"userId": "u"}, bson.M{"userId": "workspace", "workspaceGroupId": "g"}, bson.M{}), mt.Failure(), mt.Rows("users", bson.M{"notificationPreferences": bson.M{"muted": true}}), mt.Rows("users"), mt.Failure())
	p := NotificationProfiles{DB: f.DB}
	if got, err := p.Recipients(ctx, nil); err != nil || got == nil || len(got) != 0 {
		t.Fatal(got, err)
	}
	if got, err := p.Senders(ctx, nil); err != nil || got == nil || len(got) != 0 {
		t.Fatal(got, err)
	}
	if got, err := RoleRecipients(ctx, f.DB, nil); err != nil || got != nil {
		t.Fatal(got, err)
	}
	if err := p.IncrementUnreadCounter(ctx, "u", 0); err != nil || len(f.Commands) != 0 {
		t.Fatal(err)
	}
	if rows, err := RoleRecipients(ctx, f.DB, []string{"user@example.org"}); err != nil || len(rows) != 1 || rows[0].UserID != "u" {
		t.Fatal(rows, err)
	}
	if _, err := p.Senders(ctx, []string{"u"}); err == nil {
		t.Fatal("missing sender error")
	}
	if muted, err := p.Muted(ctx, "u"); !muted || err != nil {
		t.Fatal(muted, err)
	}
	if muted, err := p.Muted(ctx, "missing"); muted || err != nil {
		t.Fatal(muted, err)
	}
	if muted, err := p.Muted(ctx, "u"); muted || err == nil {
		t.Fatal(muted, err)
	}
	r := NotificationRecipient(bson.M{"blockedUserIds": bson.A{1, "b"}, "devices": bson.A{false, bson.M{"firebaseToken": "a", "huaweiToken": "b"}, bson.M{"firebaseToken": "t", "deviceId": " valid "}}})
	if len(r.BlockedUserIDs) != 1 || r.BlockedUserIDs[0] != "b" || len(r.Devices) != 1 || r.Devices[0].DeviceID != "valid" {
		t.Fatal(r)
	}
}
