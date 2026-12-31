package repository

import (
	mt "github.com/fssrepository/myscoutee-base/server/go/internal/mongotest"
	"go.mongodb.org/mongo-driver/v2/bson"
	"testing"
	"time"
)

func TestIntegrationSubscriptionAndTokenScope(t *testing.T) {
	now := time.Unix(100, 0)
	f := mt.New(t, mt.Rows("tokens", bson.M{}), mt.Rows("subscriptions", bson.M{"n": 1}))
	if row, err := TokenByHash(t.Context(), f.DB, "digest"); err != nil || row == nil || f.Commands[0].Lookup("filter", "tokenHash").StringValue() != "digest" {
		t.Fatal(row, err)
	}
	if ok, err := HasSubscription(t.Context(), f.DB, "user", "created", now); err != nil || !ok {
		t.Fatal(ok, err)
	}
	m := f.Commands[1].Lookup("pipeline", "0", "$match").Document()
	if m.Lookup("ownerUserId").StringValue() != "user" || !m.Lookup("enabled").Boolean() || m.Lookup("name").StringValue() != "created" || m.Lookup("expiresAt", "$gt").DateTime() != now.UnixMilli() {
		t.Fatal(m)
	}
}
