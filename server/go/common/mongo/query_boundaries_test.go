package mongo

import (
	"context"
	"slices"
	"testing"

	mt "github.com/fssrepository/myscoutee-base/server/go/internal/mongotest"
	"go.mongodb.org/mongo-driver/v2/bson"
)

func TestIndexSelectionAndConfigurationFailures(t *testing.T) {
	ctx := t.Context()
	if EnsureNamedIndexes(ctx, nil, "none") != nil {
		t.Fatal("empty selection")
	}
	f := mt.New(t, mt.Written(1), mt.Written(1), mt.Written(1))
	if err := EnsureIndexes(ctx, f.DB, "accessGrants"); err != nil {
		t.Fatal(err)
	}
	if err := ensureIndexes(ctx, f.DB, nil, nil, []byte(`{"b":[{"name":"b"}],"a":[{"name":"a"}]}`)); err != nil {
		t.Fatal(err)
	}
	if f.Commands[1].Lookup("createIndexes").StringValue() != "a" || f.Commands[2].Lookup("createIndexes").StringValue() != "b" {
		t.Fatal(f.Commands)
	}
	data := []byte(`{"a":[{"key":{"id":1}},{"key":{"id":1},"name":"extra"},{"key":{"id":1},"name":"wanted"}]}`)
	for _, names := range [][]string{{"missing"}, {"wanted", "missing"}} {
		if err := ensureIndexes(ctx, f.DB, []string{"a"}, names, data); err == nil {
			t.Fatal(names)
		}
	}
	if err := ensureIndexes(ctx, f.DB, nil, nil, []byte("{")); err == nil {
		t.Fatal("invalid definitions")
	}
	if err := EnsureNamedIndexes(ctx, f.DB, "accessGrants", "access_grant_sync_key"); err == nil {
		t.Fatal("missing driver error")
	}
	if indexes, err := f.Commands[3].Lookup("indexes").Array().Values(); err != nil || len(indexes) != 1 {
		t.Fatal(indexes, err)
	}
}

func TestPrivacyEmptySelectorsNeverWrite(t *testing.T) {
	ctx := t.Context()
	f := mt.New(t, mt.Written(1), mt.Written(1), mt.Failure())
	for _, args := range [][2]string{{"collection", " "}, {"", "user"}, {"collection", "user"}} {
		if err := DeleteByAnyField(ctx, f.DB, args[0], args[1], " "); err != nil {
			t.Fatal(err)
		}
		if err := Anonymize(ctx, f.DB, args[0], args[1], " "); err != nil {
			t.Fatal(err)
		}
	}
	if len(f.Commands) != 0 {
		t.Fatal(f.Commands)
	}
	if err := DeleteByAnyField(ctx, f.DB, "records", "u", " ", "owner"); err != nil {
		t.Fatal(err)
	}
	if err := Anonymize(ctx, f.DB, "records", "u", "owner", "actor"); err == nil {
		t.Fatal("expected second write failure")
	}
	if f.Commands[0].Lookup("deletes", "0", "q", "$or", "0", "owner").StringValue() != "u" || f.Commands[1].Lookup("updates", "0", "u", "$set", "owner").StringValue() != "deleted-user" {
		t.Fatal(f.Commands)
	}
}

func TestScopedPaginationAndTotals(t *testing.T) {
	ctx := t.Context()
	type row struct{ Owner string }
	items := make([]any, 1001)
	for i := range items {
		items[i] = row{"a"}
	}
	items[0] = row{"denied"}
	items[1000] = row{"b"}
	f := mt.New(t, mt.Rows("docs", items...), mt.Rows("docs", items...), mt.Rows("docs", bson.M{"owner": false}), bson.D{{Key: "ok", Value: 1}, {Key: "cursor", Value: bson.M{"id": int64(1), "ns": "test.docs", "firstBatch": bson.A{row{"a"}}}}}, mt.Failure(), mt.Written(1))
	owner := func(v row) string { return v.Owner }
	calls := 0
	selectOwners := func(_ context.Context, ids []string) (map[string]bool, error) {
		calls++
		if calls == 1 && !slices.Equal(ids, []string{"denied", "a"}) {
			t.Fatal(ids)
		}
		return map[string]bool{"a": true, "b": true}, nil
	}
	c := f.DB.Collection("docs")
	got, err := OwnerScoped(ctx, c, bson.D{}, nil, 998, 2, owner, selectOwners)
	if err != nil || !slices.Equal(got, []row{{"a"}, {"b"}}) || calls != 2 {
		t.Fatal(got, calls, err)
	}
	got, err = OwnerScoped(ctx, c, bson.D{}, bson.D{{Key: "owner", Value: 1}}, 0, 0, owner, selectOwners)
	if err != nil || len(got) != 1000 {
		t.Fatal(len(got), err)
	}
	for range 2 {
		if _, err := OwnerScoped(ctx, c, bson.D{}, nil, 0, 1, owner, selectOwners); err == nil {
			t.Fatal("partial result")
		}
	}
	for _, tc := range []struct {
		offset int64
		rows   int
		count  bool
	}{{0, 0, false}, {3, 0, true}, {3, 1, false}, {0, 2, true}} {
		f := mt.New(t, mt.Rows("docs", bson.M{"n": int64(42)}))
		n, err := PageTotal(ctx, f.DB.Collection("docs"), bson.M{}, tc.offset, 2, tc.rows)
		if err != nil || tc.count != (len(f.Commands) > 0) || tc.count && n != 42 || !tc.count && n != tc.offset+int64(tc.rows) {
			t.Fatal(n, err, tc)
		}
	}
}
