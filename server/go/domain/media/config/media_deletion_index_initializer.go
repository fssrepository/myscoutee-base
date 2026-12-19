package config

import (
	"context"

	"go.mongodb.org/mongo-driver/v2/mongo"

	store "github.com/fssrepository/myscoutee-base/server/go/common/mongo"
	"github.com/fssrepository/myscoutee-base/server/go/domain/media/document"
)

func EnsureDeletionIndexes(ctx context.Context, db *mongo.Database, separateRetryQueue bool) error {
	names := []string{"media_deletion_due_v1"}
	if separateRetryQueue {
		names = append(names, "media_deletion_retry_batch", "media_deletion_handoff_due")
	}
	return store.EnsureNamedIndexes(ctx, db, document.MediaDeletions, names...)
}
