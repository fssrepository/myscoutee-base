package service

import (
	"slices"
	"testing"

	mt "github.com/fssrepository/myscoutee-base/server/go/internal/mongotest"
	"go.mongodb.org/mongo-driver/v2/bson"
)

func TestPersonalBlockVisibility(t *testing.T) {
	a := bson.M{"userId": "a", "blockedUserIds": bson.A{"b"}}
	b := bson.M{"userId": "b"}
	c := bson.M{"userId": "c"}
	if !PersonalBlockBetween(a, b) || !PersonalBlockBetween(b, a) || PersonalBlockBetween(a, c) || PersonalBlockBetween(b, c) {
		t.Fatal("visibility must be mutual and pair-specific")
	}
	filter := VisiblePeerFilter(a, "a")
	if filter["blockedUserIds"].(bson.M)["$ne"] != "a" || !slices.Equal(filter["userId"].(bson.M)["$nin"].([]string), []string{"b", "a"}) {
		t.Fatalf("filter %v", filter)
	}
	if _, ok := VisiblePeerFilter(b)["userId"]; ok {
		t.Fatal("unnecessary exclusion")
	}
	if _, ok := (&Principal{User: a}).Profile("")["blockedUserIds"]; ok {
		t.Fatal("private list in profile")
	}
	db := mt.New(t, bson.D{{Key: "ok", Value: 1}, {Key: "values", Value: bson.A{"c"}}})
	ids, err := HiddenPeerIDs(t.Context(), db.DB, a)
	if err != nil || !slices.Equal(ids, []string{"c", "b"}) || db.Commands[0].Lookup("query", "blockedUserIds").StringValue() != "a" {
		t.Fatalf("hidden ids %v, %v", ids, err)
	}
}
