package repository

import (
	"testing"

	mt "github.com/fssrepository/myscoutee-base/server/go/internal/mongotest"
	"go.mongodb.org/mongo-driver/v2/bson"
)

func TestGuideLookupsAreScreenScopedAndOrdered(t *testing.T) {
	f := mt.New(t, mt.Rows("fields", bson.M{"n": 1}), mt.Rows("fields", bson.M{}))
	if ok, err := HasScreen(t.Context(), f.DB, "entry"); err != nil || !ok {
		t.Fatal(ok, err)
	}
	if rows, err := GuideFields(t.Context(), f.DB, "entry"); err != nil || len(rows) != 1 {
		t.Fatal(rows, err)
	}
	if f.Commands[0].Lookup("pipeline", "0", "$match", "screenKey").StringValue() != "entry" || f.Commands[0].Lookup("pipeline", "1", "$limit").AsInt64() != 1 || f.Commands[1].Lookup("filter", "screenKey").StringValue() != "entry" || f.Commands[1].Lookup("sort", "order").AsInt64() != 1 {
		t.Fatal(f.Commands)
	}
}
