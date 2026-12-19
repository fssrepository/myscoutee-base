package service

import (
	"context"

	"go.mongodb.org/mongo-driver/v2/mongo"

	mongostore "github.com/fssrepository/myscoutee-base/server/go/common/mongo"
	"github.com/fssrepository/myscoutee-base/server/go/domain/help/document"
)

func AnonymizeAuthors(ctx context.Context, db *mongo.Database, user string) error {
	if err := mongostore.Anonymize(ctx, db, "helpCenterAudit", user, "actorUserId"); err != nil {
		return err
	}
	return mongostore.Anonymize(ctx, db, document.HelpCenterRevisionCollection, user, "createdUser", "updatedUser")
}
