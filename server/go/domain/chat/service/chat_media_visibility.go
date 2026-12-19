package service

import (
	"context"

	"go.mongodb.org/mongo-driver/v2/bson"
	"go.mongodb.org/mongo-driver/v2/mongo"
	"go.mongodb.org/mongo-driver/v2/mongo/options"

	mongostore "github.com/fssrepository/myscoutee-base/server/go/common/mongo"
	"github.com/fssrepository/myscoutee-base/server/go/domain/chat/document"
	"github.com/fssrepository/myscoutee-base/server/go/domain/chat/dto"
)

func MediaVisibility(ctx context.Context, db *mongo.Database, urls []string) ([]dto.ChatMessageMediaVisibilityDTO, error) {
	filter := bson.M{"$or": bson.A{bson.M{"attachments.url": bson.M{"$in": urls}}, bson.M{"attachments.previewUrl": bson.M{"$in": urls}}}}
	return mongostore.Find[dto.ChatMessageMediaVisibilityDTO](ctx, db.Collection(document.ChatMessageCollection), filter, options.Find().SetProjection(bson.M{"chatId": 1, "deletedAtIso": 1}))
}
