package config

import (
	mt "github.com/fssrepository/myscoutee-base/server/go/internal/mongotest"
	"testing"
)

func TestMediaIndexesAreScopedToAttachments(t *testing.T) {
	f := mt.New(t, mt.Written(1))
	if err := EnsureMediaIndexes(t.Context(), f.DB); err != nil {
		t.Fatal(err)
	}
	indexes, err := f.Commands[0].Lookup("indexes").Array().Values()
	if err != nil || len(indexes) != 2 {
		t.Fatal(indexes, err)
	}
	names := map[string]bool{}
	for _, v := range indexes {
		names[v.Document().Lookup("name").StringValue()] = true
	}
	if !names["media_attachments_url"] || !names["media_attachments_previewUrl"] {
		t.Fatal(names)
	}
}
