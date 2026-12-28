package repository

import (
	"testing"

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
