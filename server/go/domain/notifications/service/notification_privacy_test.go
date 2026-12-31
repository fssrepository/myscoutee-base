package service

import (
	"testing"

	mt "github.com/fssrepository/myscoutee-base/server/go/internal/mongotest"
	"go.mongodb.org/mongo-driver/v2/bson"
)

func TestPurgeRemovesRecipientDataAndRedactsSenderReferences(t *testing.T) {
	ok := mt.Written(1)
	f := mt.New(t, ok, ok, ok, ok, ok)
	if err := PurgeDeliveryData(t.Context(), f.DB, "user"); err != nil {
		t.Fatal(err)
	}
	if len(f.Commands) != 5 {
		t.Fatal(len(f.Commands))
	}
	queue, inbox, redact := f.Commands[0], f.Commands[1], f.Commands[2]
	if queue.Lookup("delete").StringValue() != "notificationOutbox" || inbox.Lookup("delete").StringValue() != "userNotifications" || inbox.Lookup("deletes", "0", "q", "recipientUserId").StringValue() != "user" {
		t.Fatal(queue, inbox)
	}
	for i, key := range []string{"recipientUserIds", "createdUser", "updatedUser"} {
		if queue.Lookup("deletes", "0", "q", "$or").Array().Index(uint(i)).Document().Lookup(key).StringValue() != "user" {
			t.Fatal(queue)
		}
	}
	for i, key := range []string{"senderUserId", "payload.senderUserId", "payload.actorUserId"} {
		if redact.Lookup("updates", "0", "q", "$or").Array().Index(uint(i)).Document().Lookup(key).StringValue() != "user" {
			t.Fatal(redact)
		}
	}
	set := redact.Lookup("updates", "0", "u", "$set").Document()
	payload, err := set.Lookup("payload").Document().Elements()
	if err != nil || len(payload) != 0 || set.Lookup("senderUserId").StringValue() != "deleted-user" || set.Lookup("title").StringValue() != "Notification from a deleted user" || set.Lookup("message").StringValue() != "This notification was sent by a deleted user." || set.Lookup("readAtIso").Type != 0 {
		t.Fatal(set)
	}
	rules := mt.New(t, ok, ok)
	if err := AnonymizeRuleAuthors(t.Context(), rules.DB, "user"); err != nil {
		t.Fatal(err)
	}
	for collection, commands := range map[string][]bson.Raw{"userNotifications": f.Commands[3:], "notificationRuleConfigs": rules.Commands} {
		for i, key := range []string{"createdUser", "updatedUser"} {
			cmd := commands[i]
			if cmd.Lookup("update").StringValue() != collection || cmd.Lookup("updates", "0", "q", key).StringValue() != "user" || cmd.Lookup("updates", "0", "u", "$set", key).StringValue() != "deleted-user" {
				t.Fatal(cmd)
			}
		}
	}
}

func TestPurgeStopsOnFirstFailedWrite(t *testing.T) {
	for failed := range 5 {
		replies := make([]bson.D, failed+1)
		for i := range failed {
			replies[i] = mt.Written(1)
		}
		replies[failed] = mt.Failure()
		f := mt.New(t, replies...)
		if err := PurgeDeliveryData(t.Context(), f.DB, "user"); err == nil || len(f.Commands) != failed+1 {
			t.Fatal(failed, err, len(f.Commands))
		}
	}
}

func TestUnblockRecountsOnlyAfterMatchingAlerts(t *testing.T) {
	for _, tc := range []struct {
		name    string
		replies []bson.D
		fail    bool
	}{
		{"no alerts", []bson.D{mt.Written(0)}, false},
		{"write error", []bson.D{mt.Failure()}, true},
		{"count error", []bson.D{mt.Written(1), mt.Failure()}, true},
		{"counter error", []bson.D{mt.Written(1), notificationCount(2), mt.Failure()}, true},
	} {
		t.Run(tc.name, func(t *testing.T) {
			f := mt.New(t, tc.replies...)
			inbox := Inbox{DB: f.DB, Recipient: "me"}
			err := inbox.SetSenderHidden(t.Context(), "peer", false)
			if (err != nil) != tc.fail || len(f.Commands) != len(tc.replies) {
				t.Fatal(err, len(f.Commands))
			}
			unset := f.Commands[0].Lookup("updates", "0", "u", "$unset").Document()
			if unset.Lookup("hiddenByBlock").Type == 0 || unset.Lookup("readAtIso").Type != 0 {
				t.Fatal(unset)
			}
		})
	}
}
