package mongoconfig

import (
	"context"
	"errors"
	"strings"
	"sync/atomic"
	"testing"
	"testing/synctest"
	"time"

	mt "github.com/fssrepository/myscoutee-base/server/go/internal/mongotest"
	"go.mongodb.org/mongo-driver/v2/bson"
)

func TestSubscriptionRefreshesOnlyAffectedFields(t *testing.T) {
	sub := Subscription{Collections: []string{"users"}, Fields: []string{"profile.name", "devices"}}
	for _, tc := range []struct {
		description bson.M
		want        bool
	}{
		{bson.M{"updatedFields": bson.M{"profile.name": "member"}}, true},
		{bson.M{"updatedFields": bson.M{"profile": bson.M{}}}, true},
		{bson.M{"updatedFields": bson.M{"devices.0.id": "phone"}}, true},
		{bson.M{"removedFields": bson.A{"profile.name"}}, true},
		{bson.M{"truncatedArrays": bson.A{bson.M{"field": "devices"}}}, true},
		{bson.M{"updatedFields": bson.M{"profile.names": 1}, "removedFields": bson.A{"device"}, "truncatedArrays": bson.A{bson.M{"field": "others"}}}, false},
	} {
		raw, err := bson.Marshal(bson.M{"operationType": "update", "ns": bson.M{"coll": "users"}, "updateDescription": tc.description})
		if err != nil {
			t.Fatal(err)
		}
		var e event
		if err := bson.Unmarshal(raw, &e); err != nil {
			t.Fatal(err)
		}
		if sub.relevant(e) != tc.want {
			t.Error(tc.description)
		}
	}
	var e event
	e.NS.Coll = "other"
	if sub.relevant(e) {
		t.Fatal("unrelated collection")
	}
	e.Operation = "rename"
	if !sub.relevant(e) {
		t.Fatal("rename must invalidate")
	}
	e.NS.Coll = "users"
	e.Operation = "update"
	if !sub.relevant(e) {
		t.Fatal("missing description must invalidate")
	}
}

func TestChangeSubscriptionRegistration(t *testing.T) {
	var c Changes
	sub := Subscription{Name: "accounts", Collections: []string{"users"}, Run: func(context.Context) (time.Time, error) { return time.Time{}, nil }}
	c.Start(t.Context(), nil)
	c.Watch(sub)
	c.Watch(Subscription{Name: "other", Collections: sub.Collections, Run: sub.Run})
	for name, invalid := range map[string]func(){
		"late watch":        func() { (&Changes{started: true}).Watch(sub) },
		"late documents":    func() { (&Changes{started: true}).Documents(sub.Collections, nil) },
		"empty collections": func() { c.Watch(Subscription{Run: sub.Run}) },
		"no refresh":        func() { c.Watch(Subscription{Collections: sub.Collections}) },
		"duplicate":         func() { c.Watch(sub) },
		"no documents":      func() { c.Documents(nil, nil) },
	} {
		t.Run(name, func(t *testing.T) {
			defer func() {
				if recover() == nil {
					t.Fatal("registration accepted")
				}
			}()
			invalid()
		})
	}
}

func TestWatchPresenceRetainsLastResultUntilDisconnect(t *testing.T) {
	var c Changes
	var failure error
	present := c.WatchPresence("pending", []string{"jobs"}, func(context.Context) (bool, error) { return failure == nil, failure })
	if present() {
		t.Fatal("presence before first refresh")
	}
	sub := c.items[0]
	if next, err := sub.Run(t.Context()); err != nil || !next.IsZero() || !present() {
		t.Fatal(next, err)
	}
	failure = errors.New("query failed")
	if _, err := sub.Run(t.Context()); !errors.Is(err, failure) || !present() {
		t.Fatal("failed refresh cleared cached presence")
	}
	sub.Disconnect()
	if present() {
		t.Fatal("stale presence after disconnect")
	}
}

func TestRefreshCoalescesBurstsAndReschedulesFailedWork(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		ctx, cancel := context.WithCancel(t.Context())
		defer cancel()
		wake := make(chan struct{}, 2)
		var calls atomic.Int32
		sub := Subscription{Name: "pending", Run: func(context.Context) (time.Time, error) {
			switch calls.Add(1) {
			case 1:
				return time.Time{}, errors.New("retry")
			case 2:
				return time.Now().Add(time.Hour), nil
			}
			return time.Time{}, nil
		}}
		go sub.work(ctx, wake)
		wake <- struct{}{}
		wake <- struct{}{}
		synctest.Wait()
		advance := func(d time.Duration, want int32) {
			t.Helper()
			time.Sleep(d)
			synctest.Wait()
			if got := calls.Load(); got != want {
				t.Fatalf("after %v: got %d calls want %d", d, got, want)
			}
		}
		advance(24*time.Millisecond, 0)
		advance(time.Millisecond, 1)
		advance(5*time.Second, 2)
		wake <- struct{}{}
		synctest.Wait()
		advance(25*time.Millisecond, 3)
		advance(time.Hour, 3)
		cancel()
		synctest.Wait()
	})
}

func TestChangeReaderProjectsAndDispatchesDocuments(t *testing.T) {
	db := mt.New(t, mt.Rows("$cmd.aggregate",
		bson.M{"_id": bson.M{"token": 1}, "operationType": "insert", "ns": bson.M{"coll": "other"}},
		bson.M{"_id": bson.M{"token": 2}, "operationType": "insert", "ns": bson.M{"coll": "users"}, "documentKey": bson.M{"_id": "u"}, "clusterTime": bson.Timestamp{T: 10, I: 2}, "fullDocument": bson.M{"_id": "u", "name": "Ada", "secret": true}},
	))
	var c Changes
	docs := c.Documents([]string{"users"}, []string{"name"})
	wakes := 0
	c.Watch(Subscription{Name: "accounts", Collections: []string{"users"}, BeforeWakeup: func() { wakes++ }, Run: func(context.Context) (time.Time, error) { return time.Time{}, nil }})
	if err := c.consume(t.Context(), db.DB, []string{"users"}); err != nil {
		t.Fatal(err)
	}
	if wakes != 2 || len(docs) != 2 || len(db.Commands) != 1 {
		t.Fatal(wakes, len(docs), len(db.Commands))
	}
	if start := <-docs; start.Collection != "" {
		t.Fatal("missing stream reset")
	}
	change := <-docs
	if change.ID.StringValue() != "u" || change.Snapshot["name"] != "Ada" || len(change.Snapshot) != 2 || change.Timestamp != (bson.Timestamp{T: 10, I: 2}) {
		t.Fatal(change)
	}
	if db.Commands[0].Lookup("pipeline", "2", "$project", "fullDocument.name").AsInt64() != 1 {
		t.Fatal("missing projection")
	}
}

func TestChangeReaderDisconnectAndCancellation(t *testing.T) {
	db := mt.New(t, mt.Failure())
	ctx, cancel := context.WithCancel(t.Context())
	defer cancel()
	var c Changes
	docs := c.Documents([]string{"users"}, nil)
	done := make(chan struct{}, 1)
	c.Watch(Subscription{Name: "accounts", Collections: []string{"users"}, Run: func(context.Context) (time.Time, error) { return time.Time{}, nil }, Disconnect: func() { cancel(); done <- struct{}{} }})
	c.Start(ctx, db.DB)
	c.Start(ctx, db.DB)
	select {
	case <-done:
	case <-time.After(3 * time.Second):
		t.Fatal("reader failed to report disconnection")
	}
	if len(db.Commands) != 1 || len(docs) != 0 {
		t.Fatal("unexpected subscription after failed watch")
	}
	for range cap(docs) {
		c.documents[0].queue <- DocumentChange{}
	}
	if err := c.publish(ctx, event{}, nil); !errors.Is(err, context.Canceled) {
		t.Fatal(err)
	}
}

func TestDocumentSnapshots(t *testing.T) {
	var c Changes
	docs := c.Documents([]string{"users"}, []string{"name"})
	raw, err := bson.Marshal(bson.M{"fullDocument": bson.M{"name": "Ada"}})
	if err != nil {
		t.Fatal(err)
	}
	empty, err := bson.Marshal(bson.M{})
	if err != nil {
		t.Fatal(err)
	}
	for operation, body := range map[string]bson.Raw{"delete": raw, "replace": empty} {
		if err := c.publish(t.Context(), event{Operation: operation}, body); err != nil {
			t.Fatal(err)
		}
		if got := <-docs; got.Operation != operation || got.Snapshot != nil {
			t.Fatal(got)
		}
	}
	bson.Raw(raw).Lookup("fullDocument").Document()[4] = 0x42 // unknown BSON type
	if err := c.publish(t.Context(), event{Operation: "insert"}, raw); err == nil || len(docs) != 0 {
		t.Fatal(err, len(docs))
	}
}

func TestChangeStreamDecodeAndBackpressure(t *testing.T) {
	names := []string{"users"}
	run := func(context.Context) (time.Time, error) { return time.Time{}, nil }
	db := mt.New(t, mt.Rows("$cmd.aggregate", bson.M{"_id": bson.M{"n": 1}, "operationType": bson.M{}}))
	var reader Changes
	reader.Watch(Subscription{Collections: names, Run: run})
	if err := reader.consume(t.Context(), db.DB, names); err == nil || !strings.Contains(err.Error(), "operationType") {
		t.Fatal(err)
	}
	for _, at := range []int{1, 2} {
		db := mt.New(t, mt.Rows("$cmd.aggregate", bson.M{"_id": bson.M{"n": 1}, "operationType": "delete"}))
		var c Changes
		ctx, cancel := context.WithCancel(t.Context())
		docs := c.Documents(names, nil)
		for range cap(docs) - at + 1 {
			c.documents[0].queue <- DocumentChange{}
		}
		calls := 0
		c.Watch(Subscription{Collections: names, Run: run, BeforeWakeup: func() {
			calls++
			if calls == at {
				cancel()
			}
		}})
		err := c.consume(ctx, db.DB, names)
		cancel()
		if !errors.Is(err, context.Canceled) || calls != at || len(docs) != cap(docs) {
			t.Fatal(err, calls, len(docs))
		}
	}
}

func TestChangeReaderReconnect(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		ctx, cancel := context.WithCancel(t.Context())
		defer cancel()
		db := mt.New(t, mt.Rows("$cmd.aggregate"), mt.Rows("$cmd.aggregate"))
		var c Changes
		docs := c.Documents([]string{"users"}, nil)
		for range cap(docs) - 1 {
			c.documents[0].queue <- DocumentChange{}
		}
		starts := 0
		c.Watch(Subscription{Collections: []string{"users"}, BeforeWakeup: func() {
			starts++
			if starts == 2 {
				cancel()
			}
		}, Run: func(context.Context) (time.Time, error) { return time.Time{}, nil }})
		c.Start(ctx, db.DB)
		synctest.Wait()
		if starts != 1 {
			t.Fatal(starts)
		}
		time.Sleep(5 * time.Second)
		synctest.Wait()
		if starts != 2 || len(db.Commands) != 2 {
			t.Fatal(starts, len(db.Commands))
		}
		var late Changes
		late.Documents([]string{"users"}, nil)
		late.Start(ctx, db.DB)
		Subscription{}.work(ctx, nil)
		synctest.Wait()
		if len(db.Commands) != 2 {
			t.Fatal("reconnected after cancellation")
		}
	})
}
