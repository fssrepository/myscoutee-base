package config

import (
	"context"

	"go.mongodb.org/mongo-driver/v2/mongo"

	mongostore "github.com/fssrepository/myscoutee-base/server/go/common/mongo"
	"github.com/fssrepository/myscoutee-base/server/go/domain/chat/document"
)

// Startup creates only the sparse attachment indexes. Seed migrations own the others.
func EnsureMediaIndexes(ctx context.Context, db *mongo.Database) error {
	return mongostore.EnsureNamedIndexes(ctx, db, document.ChatMessageCollection, "media_attachments_url", "media_attachments_previewUrl")
}
