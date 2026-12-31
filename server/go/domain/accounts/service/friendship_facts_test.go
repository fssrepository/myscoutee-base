package service

import (
	mt "github.com/fssrepository/myscoutee-base/server/go/internal/mongotest"
	"go.mongodb.org/mongo-driver/v2/bson"
	"testing"
)

func TestFriendshipFacts(t *testing.T) {
	ctx := t.Context()
	const expected = "2:😀\ue000"
	if friendshipID("😀", "\ue000") != expected || friendshipID("\ue000", "😀") != expected {
		t.Fatal("pair order must follow UTF-16")
	}
	pair := func(a, b string) bson.M { return bson.M{"leftUserId": a, "rightUserId": b} }
	f := mt.New(t, mt.Rows("friends"), mt.Rows("friends", pair("a", "b")), mt.Failure(), mt.Failure(), mt.Rows("friends", pair("a", "b"), pair("c", "a"), pair("a", "a"), pair("a", ""), pair("b", "c")))
	facts := FriendshipFacts{DB: f.DB}
	for _, p := range [][2]string{{" ", "b"}, {"a", ""}, {"a", "a"}, {"a", "b"}} {
		if got, err := facts.PairExists(ctx, p[0], p[1]); got || err != nil {
			t.Fatal(p, got, err)
		}
	}
	if got, err := facts.PairExists(ctx, "b", "a"); !got || err != nil || f.Commands[1].Lookup("filter", "_id").StringValue() != "1:ab" {
		t.Fatal(got, err)
	}
	if got, err := facts.PairExists(ctx, "b", "a"); got || err == nil {
		t.Fatal(got, err)
	}
	if ids, err := facts.LoadFriendIDs(ctx, " "); err != nil || len(ids) != 0 {
		t.Fatal(ids, err)
	}
	if ids, err := facts.LoadFriendIDs(ctx, "a"); err == nil || ids != nil {
		t.Fatal(ids, err)
	}
	if ids, err := facts.LoadFriendIDs(ctx, "a"); err != nil || len(ids) != 2 || !ids["b"] || !ids["c"] {
		t.Fatal(ids, err)
	}
}
