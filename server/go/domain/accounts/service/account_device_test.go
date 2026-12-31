package service

import (
	"errors"
	"testing"

	"github.com/fssrepository/myscoutee-base/server/go/domain/accounts/api"
	mt "github.com/fssrepository/myscoutee-base/server/go/internal/mongotest"
	"go.mongodb.org/mongo-driver/v2/bson"
	"go.mongodb.org/mongo-driver/v2/mongo"
)

func TestDeviceAddressMatchingAndStorageErrors(t *testing.T) {
	ctx := t.Context()
	rows := func(items ...any) bson.D { return mt.Rows("users", bson.M{"_id": "u", "devices": bson.A(items)}) }
	bad := bson.M{"firebaseToken": "f", "huaweiToken": "h"}
	one := bson.M{"deviceId": "one", "firebaseToken": "first"}
	f := mt.New(t, mt.Rows("users"), mt.Rows("users", bson.M{"_id": "u"}), mt.Failure(), rows(bad), rows(false, one), mt.Written(1), rows(one), mt.Written(1), rows(one), mt.Written(1))
	d := Devices{DB: f.DB}
	if err := d.Register(ctx, "u", "one", "new", "", nil); err != nil {
		t.Fatal(err)
	}
	if err := d.Register(ctx, "u", "one", "new", "", nil); err == nil || f.Commands[2].Lookup("updates", "0", "q", "devices").Type != bson.TypeNull {
		t.Fatal("failed write", err)
	}
	if err := d.Register(ctx, "u", "", "new", "", nil); !errors.Is(err, api.ErrDestination) {
		t.Fatal(err)
	}
	for i, token := range []string{"first", "", "second"} {
		id := ""
		if i > 0 {
			id = "other"
		}
		if err := d.Register(ctx, "u", id, token, "android", nil); err != nil {
			t.Fatal(err)
		}
		after := f.Commands[5+2*i].Lookup("updates", "0", "u", "$set", "devices").Array()
		if got, err := after.Values(); err != nil || len(got) != 2 || got[1].Document().Lookup("firebaseToken").StringValue() != token {
			t.Fatal(after, err)
		}
	}
	if ok, err := replaceDevices(ctx, nil, mongo.NewSingleResultFromDocument(bson.M{}, mongo.ErrNoDocuments, nil), nil); ok || err == nil {
		t.Fatal(ok, err)
	}
	f = mt.New(t, rows(bad), rows(one), rows(false, one), mt.Written(1), rows(bad), mt.Failure())
	d.DB = f.DB
	if err := d.Remove(ctx, "u", "", "first"); !errors.Is(err, api.ErrDestination) {
		t.Fatal(err)
	}
	if err := d.Remove(ctx, "u", "", ""); err != nil || len(f.Commands) != 2 {
		t.Fatal(err)
	}
	if err := d.Remove(ctx, "u", "one", ""); err != nil || len(f.Commands) != 4 {
		t.Fatal(err)
	}
	if n, k, err := d.RemoveInvalid(ctx, []string{"u"}, nil); n != 0 || k != 0 || err != nil {
		t.Fatal(n, k, err)
	}
	if n, k, err := d.RemoveInvalid(ctx, []string{"u", "v"}, map[string]bool{"first": true}); n != 0 || k != 0 || err == nil {
		t.Fatal(n, k, err)
	}
}
