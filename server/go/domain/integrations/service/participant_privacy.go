package service

import (
	"context"
	"strings"

	"go.mongodb.org/mongo-driver/v2/mongo"

	store "github.com/fssrepository/myscoutee-base/server/go/common/mongo"
)

type ParticipantRecords interface {
	RemoveParticipantInvites(context.Context, *mongo.Database, string) error
	RemoveExternalIDs(context.Context, *mongo.Database, string) error
}

func PurgeParticipantData(ctx context.Context, db *mongo.Database, user string, product ParticipantRecords) error {
	if strings.TrimSpace(user) == "" {
		return nil
	}
	for _, collection := range []string{"integrationTokens", "mcpAuthorizations", "mcpEventSubscriptions", "integrationWebhookDeliveries"} {
		if err := store.DeleteByAnyField(ctx, db, collection, user, "ownerUserId"); err != nil {
			return err
		}
		if collection == "mcpAuthorizations" && product != nil {
			if err := product.RemoveParticipantInvites(ctx, db, user); err != nil {
				return err
			}
		}
	}
	if product != nil {
		return product.RemoveExternalIDs(ctx, db, user)
	}
	return nil
}
