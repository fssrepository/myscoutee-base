package repository

import (
	"errors"
	"maps"
	"testing"
	"time"

	"go.mongodb.org/mongo-driver/v2/bson"

	"github.com/fssrepository/myscoutee-base/server/go/domain/chat/api"
	mt "github.com/fssrepository/myscoutee-base/server/go/internal/mongotest"
)

func TestDirectChatOnlyChangesPendingCounter(t *testing.T) {
	for _, tc := range []struct {
		before, status, actor, target string
		delta                         int32
	}{
		{"", "pending", "a", "b", 1},
		{"rejected", "pending", "a", "b", 1},
		{"pending", "approved", "b", "a", -1},
		{"pending", "rejected", "b", "a", -1},
		{"pending", "pending", "a", "b", 0},
		{"approved", "approved", "b", "a", 0},
	} {
		t.Run(tc.before+"-"+tc.status, func(t *testing.T) {
			db := mt.New(t, mt.Written(1))
			op := ContactOperation{PairID: "1:ab", Actor: tc.actor, Target: tc.target, PreviousStatus: tc.before}
			if err := op.ApplyAccounts(t.Context(), db.DB, api.Change{RequestedBy: "a", Status: tc.status, Version: new(int64(2))}); err != nil {
				t.Fatal(err)
			}
			if tc.delta == 0 {
				if len(db.Commands) != 0 {
					t.Fatal("unchanged pending membership must not write a counter")
				}
				return
			}
			if len(db.Commands) != 1 {
				t.Fatalf("expected one counter update, got %d commands", len(db.Commands))
			}
			cmd := db.Commands[0]
			change := cmd.Lookup("updates", "0").Document()
			set := change.Lookup("u", "0", "$set").Document()
			if cmd.Lookup("update").StringValue() != "users" || change.Lookup("q", "userId").StringValue() != "b" ||
				set.Lookup("contactRequestsPending", "$max", "1", "$add", "1").Int32() != tc.delta ||
				set.Lookup("contactPermissionCounterVersions."+contactHash(op.PairID)).Int64() != 2 || set.Lookup("activities").Type != 0 {
				t.Fatal("unexpected counter update", cmd)
			}
		})
	}
}

func TestContactDecisionReplay(t *testing.T) {
	draft := api.Change{ID: "pair", Status: "approved", RequestedBy: "a", Version: new(int64(2))}
	saved := ContactOperation{Actor: "b", Target: "a", Workspace: new("group"), Change: draft}
	for _, tc := range []struct {
		name   string
		change func(*ContactOperation)
	}{
		{"actor", func(o *ContactOperation) { o.Actor = "c" }},
		{"target", func(o *ContactOperation) { o.Target = "c" }},
		{"requester", func(o *ContactOperation) { o.Change.RequestedBy = "b" }},
		{"status", func(o *ContactOperation) { o.Change.Status = "rejected" }},
		{"version", func(o *ContactOperation) { o.Change.Version = new(int64(3)) }},
		{"missing version", func(o *ContactOperation) { o.Change.Version = nil }},
		{"workspace", func(o *ContactOperation) { o.Workspace = nil }},
	} {
		t.Run(tc.name, func(t *testing.T) {
			other := saved
			tc.change(&other)
			db := mt.New(t, mt.Value(other))
			if _, err := AcceptContact(t.Context(), db.DB, "b", "a", "group", "pending", draft); !errors.Is(err, ErrContactConflict) {
				t.Fatal(err)
			}
		})
	}
	db := mt.New(t, mt.Value(saved), mt.Failure())
	if op, err := AcceptContact(t.Context(), db.DB, "b", "a", "group", "pending", draft); err != nil || op.Group() != "group" {
		t.Fatal(op, err)
	}
	insert := db.Commands[0].Lookup("update", "$setOnInsert").Document()
	if insert.Lookup("previousStatus").StringValue() != "pending" || insert.Lookup("change", "_id").StringValue() != draft.ID || insert.Lookup("change", "id").Type != 0 {
		t.Fatal(insert)
	}
	if _, err := AcceptContact(t.Context(), db.DB, "b", "a", nil, "", api.Change{}); err == nil || errors.Is(err, ErrContactConflict) {
		t.Fatal(err)
	}
}

func TestContactQueueScheduling(t *testing.T) {
	later := time.Now().UTC().Truncate(time.Millisecond).Add(time.Hour)
	db := mt.New(t, mt.Written(1), mt.Rows(ContactOperations), mt.Rows(ContactOperations),
		mt.Rows(ContactOperations, bson.M{"due": later}), mt.Rows(ContactOperations, bson.M{"due": time.Unix(0, 0)}),
		mt.Rows(ContactOperations), mt.Rows(ContactOperations, bson.M{"due": false}), mt.Failure())
	ctx := t.Context()
	if err := EnsureContactAccessIndexes(ctx, db.DB); err != nil {
		t.Fatal(err)
	}
	for i, pair := range []string{"pair", ""} {
		if _, err := PendingContacts(ctx, db.DB, pair); err != nil {
			t.Fatal(err)
		}
		cmd := db.Commands[i+1]
		filter := cmd.Lookup("filter").Document()
		if pair == "" {
			if cmd.Lookup("sort", "nextAttemptAt").AsInt64() != 1 || filter.Lookup("$or", "1", "leaseUntil", "$lte").DateTime() != filter.Lookup("nextAttemptAt", "$lte").DateTime() {
				t.Fatal(cmd)
			}
		} else if cmd.Lookup("sort", "acceptedAt").AsInt64() != 1 || filter.Lookup("pairId").StringValue() != pair || filter.Lookup("$or").Type != 0 {
			t.Fatal(cmd)
		}
	}
	if due, err := NextContact(ctx, db.DB); err != nil || !due.Equal(later) {
		t.Fatal(due, err)
	}
	minimum := time.Now().Add(5 * time.Second)
	if due, err := NextContact(ctx, db.DB); err != nil || due.Before(minimum) || due.After(time.Now().Add(5*time.Second)) {
		t.Fatal(due, err)
	}
	if due, err := NextContact(ctx, db.DB); err != nil || !due.IsZero() {
		t.Fatal(due, err)
	}
	for range 2 {
		if _, err := NextContact(ctx, db.DB); err == nil {
			t.Fatal("missed queue failure")
		}
	}
}

func TestContactCounterReplayChecksOwner(t *testing.T) {
	op := ContactOperation{PairID: "ab", Actor: "a", Target: "b"}
	v := api.Change{RequestedBy: "a", Status: "pending"}
	db := mt.New(t, mt.Written(0), mt.Rows("users", bson.M{"_id": "b"}), mt.Written(0), mt.Rows("users"), mt.Failure())
	if err := op.ApplyAccounts(t.Context(), db.DB, v); err == nil || len(db.Commands) != 0 {
		t.Fatal(err, db.Commands)
	}
	v.Version = new(int64(1))
	if err := op.ApplyAccounts(t.Context(), db.DB, v); err != nil || db.Commands[1].Lookup("filter", "userId").StringValue() != "b" {
		t.Fatal(err, db.Commands)
	}
	for range 2 {
		if err := op.ApplyAccounts(t.Context(), db.DB, v); err == nil {
			t.Fatal("missing account or failed write treated as replay")
		}
	}
}

func TestStoredContactChangeUsesNestedMongoID(t *testing.T) {
	for _, change := range []api.Change{{ID: "pair"}, {ID: "pair", Message: "hello", GroupChatID: "group", Status: "approved", RequestedBy: "u", RequestedAtISO: "then", LeftUserID: "l", RightUserID: "r", DecidedAtISO: new("now"), Version: new(int64(0))}} {
		raw, err := bson.Marshal(change)
		if err != nil {
			t.Fatal(err)
		}
		var expected bson.M
		if err := bson.Unmarshal(raw, &expected); err != nil {
			t.Fatal(err)
		}
		expected["_id"] = expected["id"]
		delete(expected, "id")
		if got := contactRecord(change); !maps.Equal(got, expected) {
			t.Fatal(got, expected)
		}
	}
}
