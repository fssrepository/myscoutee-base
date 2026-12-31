package repository

import (
	"math"
	"testing"

	mt "github.com/fssrepository/myscoutee-base/server/go/internal/mongotest"
	"go.mongodb.org/mongo-driver/v2/bson"
)

func TestNotificationProfilesSkipEmptyQueries(t *testing.T) {
	ctx := t.Context()
	var p NotificationProfiles
	if rows, err := p.Recipients(ctx, nil); err != nil || len(rows) != 0 {
		t.Fatal(rows, err)
	}
	if rows, err := p.Senders(ctx, nil); err != nil || len(rows) != 0 {
		t.Fatal(rows, err)
	}
	if rows, err := RoleRecipients(ctx, nil, nil); err != nil || rows != nil {
		t.Fatal(rows, err)
	}
	if err := p.IncrementUnreadCounter(ctx, "id", 0); err != nil {
		t.Fatal(err)
	}
}
func TestNotificationProfilesSelection(t *testing.T) {
	ctx := t.Context()
	f := mt.New(t, mt.Rows("users", bson.M{"userId": "group", "workspaceGroupId": "g"}, bson.M{}, bson.M{"userId": "owner"}), mt.Failure(), mt.Rows("users"), mt.Failure())
	p := NotificationProfiles{DB: f.DB}
	rows, err := RoleRecipients(ctx, f.DB, []string{"owner@example.org"})
	if err != nil || len(rows) != 1 || rows[0].UserID != "owner" {
		t.Fatal(rows, err)
	}
	if _, err := p.Senders(ctx, []string{"owner"}); err == nil {
		t.Fatal("missing sender error")
	}
	if muted, err := p.Muted(ctx, "missing"); muted || err != nil {
		t.Fatal(muted, err)
	}
	if muted, err := p.Muted(ctx, "failed"); muted || err == nil {
		t.Fatal(muted, err)
	}
	user := bson.M{"blockedUserIds": bson.A{false, "blocked"}, "devices": bson.A{false, bson.M{"firebaseToken": "f", "huaweiToken": "h"}, bson.M{"deviceId": " d ", "firebaseToken": "valid"}}}
	for _, lon := range []float64{1, math.Inf(1), math.NaN()} {
		user["locationCoordinates"] = bson.M{"latitude": int32(2), "longitude": lon}
		got := NotificationRecipient(user)
		if got.HasDeliveryLocation != (lon == 1) || len(got.BlockedUserIDs) != 1 || len(got.Devices) != 1 || got.Devices[0].DeviceID != "d" {
			t.Fatal(got)
		}
	}
}
