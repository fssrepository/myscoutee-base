package repository

import (
	"testing"

	mt "github.com/fssrepository/myscoutee-base/server/go/internal/mongotest"
	"go.mongodb.org/mongo-driver/v2/bson"
)

func TestLanguageBundleAndMessageFilters(t *testing.T) {
	f := mt.New(t, mt.Rows("bundles", bson.M{}), mt.Rows("messages", bson.M{}))
	if v, err := BundleVersion(t.Context(), f.DB, "hu"); err != nil || v == nil {
		t.Fatal(v, err)
	}
	if rows, err := LanguageMessages(t.Context(), f.DB, "hu"); err != nil || len(rows) != 1 {
		t.Fatal(rows, err)
	}
	for _, c := range f.Commands {
		if c.Lookup("filter", "lang").StringValue() != "hu" {
			t.Fatal(c)
		}
	}
}
