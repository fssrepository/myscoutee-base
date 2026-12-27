package mongo

import (
	"errors"
	"testing"

	"go.mongodb.org/mongo-driver/v2/bson"
	driver "go.mongodb.org/mongo-driver/v2/mongo"
)

func TestMongoIDsKeepTextAndObjectIdentities(t *testing.T) {
	type entity struct {
		ID MongoID `bson:"_id"`
	}
	for _, tc := range []struct {
		id  MongoID
		typ bson.Type
	}{
		{"507f1f77bcf86cd799439011", bson.TypeObjectID},
		{"pm_507f1f77bcf86cd799439011", bson.TypeString},
		{"legacy", bson.TypeString},
	} {
		raw, err := bson.Marshal(entity{ID: tc.id})
		if err != nil || bson.Raw(raw).Lookup("_id").Type != tc.typ {
			t.Fatal(tc, err)
		}
		var row entity
		if err := bson.Unmarshal(raw, &row); err != nil || row.ID != tc.id {
			t.Fatal(row, err)
		}
	}
}

func TestReadOneDistinguishesAbsenceFromStorageErrors(t *testing.T) {
	type record struct {
		Name string `bson:"name"`
	}
	doc := bson.M{"name": "Alice"}
	row, err := One[record](driver.NewSingleResultFromDocument(doc, nil, nil))
	if err != nil || row == nil || row.Name != "Alice" {
		t.Fatal(row, err)
	}
	row, err = One[record](driver.NewSingleResultFromDocument(doc, driver.ErrNoDocuments, nil))
	if row != nil || err != nil {
		t.Fatal(row, err)
	}
	failure := errors.New("read error")
	row, err = One[record](driver.NewSingleResultFromDocument(doc, failure, nil))
	if row != nil || !errors.Is(err, failure) {
		t.Fatal(row, err)
	}
}

func TestShortPageComputesTotalWithoutAnotherDatabaseRead(t *testing.T) {
	for _, tc := range []struct {
		offset int64
		rows   int
		total  int64
	}{{0, 0, 0}, {0, 3, 3}, {12, 1, 13}} {
		if n, err := PageTotal(t.Context(), nil, nil, tc.offset, 12, tc.rows); err != nil || n != tc.total {
			t.Fatal(tc, n, err)
		}
	}
}
