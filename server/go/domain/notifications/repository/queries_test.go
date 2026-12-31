package repository

import (
	"testing"

	mt "github.com/fssrepository/myscoutee-base/server/go/internal/mongotest"
	"go.mongodb.org/mongo-driver/v2/bson"
)

func TestOutboxStatusAndRecipientFilters(t *testing.T) {
	ctx := t.Context()
	count := mt.Rows("outbox", bson.M{"n": int64(3)})
	f := mt.New(t, count, count, mt.Written(2), mt.Failure())
	if n, err := OutboxCount(ctx, f.DB, "PENDING"); err != nil || n != 3 {
		t.Fatal(n, err)
	}
	if n, err := GroupOutboxCount(ctx, f.DB, "team", "FAILED"); err != nil || n != 3 {
		t.Fatal(n, err)
	}
	for i, status := range []string{"PENDING", "FAILED"} {
		match := f.Commands[i].Lookup("pipeline", "0", "$match").Document()
		if match.Lookup("status").StringValue() != status || (i == 0) != (match.Lookup("baseGroupId").Type == 0) || i == 1 && match.Lookup("baseGroupId").StringValue() != "team" {
			t.Fatal(match)
		}
	}
	if n, err := DeleteNotifications(ctx, f.DB, "user"); err != nil || n != 2 {
		t.Fatal(n, err)
	}
	if f.Commands[2].Lookup("deletes", "0", "q", "recipientUserId").StringValue() != "user" {
		t.Fatal(f.Commands[2])
	}
	if n, err := DeleteNotifications(ctx, f.DB, "user"); err == nil || n != 0 {
		t.Fatal(n, err)
	}
}
