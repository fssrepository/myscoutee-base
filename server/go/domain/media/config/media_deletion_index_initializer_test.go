package config

import (
	mt "github.com/fssrepository/myscoutee-base/server/go/internal/mongotest"
	"testing"
)

func TestSharedDeletionQueueOnlyCreatesDueIndex(t *testing.T) {
	f := mt.New(t, mt.Written(1))
	if err := EnsureDeletionIndexes(t.Context(), f.DB, false); err != nil {
		t.Fatal(err)
	}
	indexes, err := f.Commands[0].Lookup("indexes").Array().Values()
	if err != nil || len(indexes) != 1 || indexes[0].Document().Lookup("name").StringValue() != "media_deletion_due_v1" {
		t.Fatal(indexes, err)
	}
}

func TestRetryQueueAddsBatchAndHandoffIndexes(t *testing.T) {
	f := mt.New(t, mt.Written(1))
	if err := EnsureDeletionIndexes(t.Context(), f.DB, true); err != nil {
		t.Fatal(err)
	}
	if indexes, err := f.Commands[0].Lookup("indexes").Array().Values(); err != nil || len(indexes) != 3 {
		t.Fatal(indexes, err)
	}
}
