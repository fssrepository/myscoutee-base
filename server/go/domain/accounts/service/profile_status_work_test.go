package service

import (
	"context"
	"errors"
	"testing"
	"time"

	"github.com/fssrepository/myscoutee-base/server/go/common/bootstrap"
	config "github.com/fssrepository/myscoutee-base/server/go/common/config/mongo"
	mt "github.com/fssrepository/myscoutee-base/server/go/internal/mongotest"
	"go.mongodb.org/mongo-driver/v2/bson"
	"go.mongodb.org/mongo-driver/v2/mongo"
)

func TestDeliverStatusOnlyAcknowledgesDeliveredWork(t *testing.T) {
	fail := errors.New("pending")
	observer := &StatusObserver{
		Changed: func(_ context.Context, _ *mongo.Database, user bson.M) error {
			if user["fail"] == true {
				return fail
			}
			return nil
		},
		Support: func(_ context.Context, _ *mongo.Database, demo bool, _ bson.M, msg bson.M) error {
			if !demo {
				t.Fatal("missing demo flag")
			}
			if msg["id"] == "fail" {
				return fail
			}
			return nil
		},
	}
	ok := bson.M{"id": "message"}
	for _, tc := range []struct {
		name     string
		msg      any
		observer *StatusObserver
		replies  []bson.D
		want     bool
	}{
		{"status failed", ok, observer, nil, false},
		{"malformed", false, observer, nil, false},
		{"no observer", ok, nil, nil, false},
		{"no support", ok, &StatusObserver{}, nil, false},
		{"no ID", bson.M{}, observer, nil, false},
		{"failed", bson.M{"id": "fail"}, observer, nil, false},
		{"pull failed", ok, observer, []bson.D{mt.Failure()}, false},
		{"unset failed", ok, observer, []bson.D{mt.Written(1), mt.Failure()}, false},
		{"success", ok, observer, []bson.D{mt.Written(1), mt.Written(1)}, true},
	} {
		t.Run(tc.name, func(t *testing.T) {
			f := mt.New(t, tc.replies...)
			user := bson.M{"userId": "u", "profileStatusWork": "rev", "profileSupportWork": bson.A{tc.msg}, "fail": tc.name == "status failed"}
			if DeliverStatus(t.Context(), f.DB, true, user, tc.observer) != tc.want || len(f.Commands) != len(tc.replies) {
				t.Fatal(len(f.Commands))
			}
			if tc.want && (f.Commands[0].Lookup("updates", "0", "u", "$pull", "profileSupportWork", "id").StringValue() != "message" || f.Commands[1].Lookup("updates", "0", "q", "profileStatusWork").StringValue() != "rev") {
				t.Fatal("acknowledged wrong revision")
			}
		})
	}
}

func TestProfileStatusSubscriptionRetry(t *testing.T) {
	full := make([]any, 20)
	for i := range full {
		full[i] = bson.M{}
	}
	f := mt.New(t, mt.Failure(), mt.Rows("users", full...), mt.Rows("users", bson.M{"profileStatusWork": "v", "profileSupportWork": bson.A{false}}), mt.Rows("users", bson.M{}))
	other := mt.New(t)
	for _, real := range []*mongo.Database{f.DB, other.DB} {
		WatchProfileStatus(bootstrap.Databases{Demo: f.DB, Real: real, Changes: map[*mongo.Database]*config.Changes{f.DB: {}, other.DB: {}}}, nil)
	}
	sub := profileStatusSubscription(f.DB, false, nil)
	if _, err := sub.Run(t.Context()); err == nil {
		t.Fatal("lost read error")
	}
	for _, retry := range []bool{true, true, false} {
		before := time.Now()
		next, err := sub.Run(t.Context())
		if err != nil || retry == next.IsZero() || retry && (next.Before(before.Add(10*time.Second)) || next.After(time.Now().Add(10*time.Second))) {
			t.Fatal(next, err)
		}
	}
}
