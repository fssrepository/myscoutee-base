package mongoconfig

import (
	"context"
	"testing"

	"go.mongodb.org/mongo-driver/v2/bson"
)

func TestDocumentChangesKeepDistinctSavesAndExcludeUnrequestedFields(t *testing.T) {
	var changes Changes
	queue := changes.Documents([]string{"events"}, []string{"title"})
	var event event
	event.NS.Coll = "events"
	for i, title := range []string{"first", "second"} {
		event.Operation = []string{"insert", "replace"}[i]
		raw, err := bson.Marshal(bson.M{"documentKey": bson.M{"_id": "one"}, "fullDocument": bson.M{"title": title, "unrelated": true}})
		if err != nil {
			t.Fatal(err)
		}
		if err := changes.publish(context.Background(), event, raw); err != nil {
			t.Fatal(err)
		}
		clear(raw)
	}
	for _, title := range []string{"first", "second"} {
		saved := <-queue
		if len(saved.Snapshot) != 1 || saved.Snapshot["title"] != title {
			t.Fatalf("expected %q only, got %v", title, saved.Snapshot)
		}
	}
}
