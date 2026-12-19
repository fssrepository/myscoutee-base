package mongoconfig

import (
	"bytes"
	"context"
	"log"
	"slices"
	"strings"
	"sync"
	"sync/atomic"
	"time"

	"go.mongodb.org/mongo-driver/v2/bson"
	"go.mongodb.org/mongo-driver/v2/mongo"
	"go.mongodb.org/mongo-driver/v2/mongo/options"
)

// Changes is configured before the server starts, one reader per physical database.
type Changes struct {
	items     []Subscription
	documents []documentObserver
	started   bool
}

// DocumentChange preserves individual writes. An empty collection marks the start
// of a stream, including reconnects. Refresh subscriptions still coalesce wakeups.
type DocumentChange struct {
	Collection, Operation string
	ID                    bson.RawValue
	Snapshot              bson.M // Projected insert or replacement, never an update lookup.
	Timestamp             bson.Timestamp
}

type documentObserver struct {
	filter Subscription
	queue  chan DocumentChange
}

func (c *Changes) Documents(collections, fields []string) <-chan DocumentChange {
	if c.started || len(collections) == 0 {
		panic("invalid Mongo document subscription")
	}
	queue := make(chan DocumentChange, 256)
	c.documents = append(c.documents, documentObserver{Subscription{Collections: collections, Fields: fields}, queue})
	return queue
}

func (c *Changes) publish(ctx context.Context, e event, raw bson.Raw) error {
	for _, observer := range c.documents {
		if !observer.filter.relevant(e) {
			continue
		}
		change := DocumentChange{Collection: e.NS.Coll, Operation: e.Operation}
		if raw != nil {
			change.ID = raw.Lookup("documentKey", "_id")
			change.ID.Value = bytes.Clone(change.ID.Value)
			change.Timestamp.T, change.Timestamp.I, _ = raw.Lookup("clusterTime").TimestampOK()
			if e.Operation == "insert" || e.Operation == "replace" {
				if saved, ok := raw.Lookup("fullDocument").DocumentOK(); ok {
					if err := bson.Unmarshal(saved, &change.Snapshot); err != nil {
						return err
					}
					for key := range change.Snapshot {
						if key != "_id" && !slices.Contains(observer.filter.Fields, key) {
							delete(change.Snapshot, key)
						}
					}
				}
			}
		}
		select {
		case observer.queue <- change:
		case <-ctx.Done():
			return ctx.Err()
		}
	}
	return nil
}

type Subscription struct {
	Name                     string
	Collections, Fields      []string
	BeforeWakeup, Disconnect func()
	Run                      func(context.Context) (time.Time, error)
}

func (c *Changes) Watch(sub Subscription) {
	if c.started || len(sub.Collections) == 0 || sub.Run == nil {
		panic("invalid Mongo change subscription: " + sub.Name)
	}
	for _, item := range c.items {
		if item.Name == sub.Name {
			panic("duplicate Mongo change subscription: " + sub.Name)
		}
	}
	c.items = append(c.items, sub)
}

// Each Changes instance belongs to one physical database. Only the owner query
// knows which future deadlines or recovery records should keep its job awake.
func (c *Changes) WatchPresence(name string, collections []string, query func(context.Context) (bool, error)) func() bool {
	var present atomic.Bool
	c.Watch(Subscription{Name: name, Collections: collections, Disconnect: func() { present.Store(false) }, Run: func(ctx context.Context) (time.Time, error) {
		ok, err := query(ctx)
		if err == nil {
			present.Store(ok)
		}
		return time.Time{}, err
	}})
	return present.Load
}

type event struct {
	Operation string                `bson:"operationType"`
	NS        struct{ Coll string } `bson:"ns"`
	Update    *struct {
		Changed   bson.M                   `bson:"updatedFields"`
		Removed   []string                 `bson:"removedFields"`
		Truncated []struct{ Field string } `bson:"truncatedArrays"`
	} `bson:"updateDescription"`
}

func (s Subscription) relevant(e event) bool {
	if e.Operation != "rename" && e.NS.Coll != "" && !slices.Contains(s.Collections, e.NS.Coll) {
		return false
	}
	if len(s.Fields) == 0 || e.Operation != "update" || e.Update == nil {
		return true
	}
	matches := func(key string) bool {
		for _, f := range s.Fields {
			if key == f || strings.HasPrefix(key, f+".") || strings.HasPrefix(f, key+".") {
				return true
			}
		}
		return false
	}
	for k := range e.Update.Changed {
		if matches(k) {
			return true
		}
	}
	for _, k := range e.Update.Removed {
		if matches(k) {
			return true
		}
	}
	for _, entry := range e.Update.Truncated {
		if matches(entry.Field) {
			return true
		}
	}
	return false
}

func (s Subscription) work(ctx context.Context, wake <-chan struct{}) {
	var timer *time.Timer
	var at time.Time
	var tick <-chan time.Time
	schedule := func(next time.Time) {
		if timer != nil {
			timer.Stop()
		}
		at = next
		timer = time.NewTimer(max(time.Millisecond, time.Until(next)))
		tick = timer.C
	}
	for {
		select {
		case <-ctx.Done():
			if timer != nil {
				timer.Stop()
			}
			return
		case <-wake:
			next := time.Now().Add(25 * time.Millisecond)
			if tick == nil || next.Before(at) {
				schedule(next)
			}
		case <-tick:
			tick = nil
			next, err := s.Run(ctx)
			if err != nil {
				log.Printf("Mongo refresh failed for %s, retrying", s.Name)
				next = time.Now().Add(5 * time.Second)
			}
			if !next.IsZero() {
				schedule(next)
			}
		}
	}
}

func (c *Changes) consume(ctx context.Context, db *mongo.Database, names []string) error {
	filter := bson.M{"$or": bson.A{bson.M{"ns.coll": bson.M{"$in": names}}, bson.M{"operationType": bson.M{"$in": bson.A{"invalidate", "dropDatabase", "rename"}}}}}
	pipeline := mongo.Pipeline{bson.D{{Key: "$match", Value: filter}}}
	if len(c.documents) > 0 {
		// Avoid copying unrelated document fields into the queued notifications.
		fields := bson.M{"_id": 1, "operationType": 1, "ns": 1, "documentKey": 1, "clusterTime": 1, "updateDescription": 1, "fullDocument._id": 1}
		for _, observer := range c.documents {
			for _, field := range observer.filter.Fields {
				fields["fullDocument."+field] = 1
			}
		}
		pipeline = append(pipeline, bson.D{{Key: "$project", Value: fields}})
	}
	cursor, err := db.Watch(ctx, pipeline, options.ChangeStream().SetMaxAwaitTime(30*time.Second))
	if err != nil {
		return err
	}
	defer cursor.Close(ctx)
	ctx, stop := context.WithCancel(ctx)
	var workers sync.WaitGroup
	defer func() { stop(); workers.Wait() }()
	wake := make([]chan struct{}, len(c.items))
	for i, s := range c.items {
		wake[i] = make(chan struct{}, 1)
		workers.Go(func() { s.work(ctx, wake[i]) })
	}
	dispatch := func(e event) {
		var affected []int
		for i, s := range c.items {
			if s.relevant(e) {
				affected = append(affected, i)
				if s.BeforeWakeup != nil {
					s.BeforeWakeup()
				}
			}
		}
		for _, i := range affected {
			select {
			case wake[i] <- struct{}{}:
			default:
			}
		}
	}
	// Subscribe first so a racing write is never lost between snapshot and watch.
	dispatch(event{})
	if err := c.publish(ctx, event{}, nil); err != nil {
		return err
	}
	for cursor.Next(ctx) {
		var e event
		if err := cursor.Decode(&e); err != nil {
			return err
		}
		dispatch(e)
		if err := c.publish(ctx, e, cursor.Current); err != nil {
			return err
		}
	}
	return cursor.Err()
}

func (c *Changes) Start(ctx context.Context, db *mongo.Database) {
	if c.started || len(c.items)+len(c.documents) == 0 {
		return
	}
	c.started = true
	var names []string
	for _, observer := range c.documents {
		names = append(names, observer.filter.Collections...)
	}
	for _, s := range c.items {
		names = append(names, s.Collections...)
	}
	go func() {
		for ctx.Err() == nil {
			if err := c.consume(ctx, db, names); err != nil && ctx.Err() == nil {
				log.Print("Mongo change reader disconnected, reconciling on reconnect")
			}
			for _, s := range c.items {
				if s.Disconnect != nil {
					s.Disconnect()
				}
			}
			select {
			case <-ctx.Done():
				return
			case <-time.After(5 * time.Second):
			}
		}
	}()
}
