package repository

import (
	"context"

	"go.mongodb.org/mongo-driver/v2/bson"
	"go.mongodb.org/mongo-driver/v2/mongo"
	"go.mongodb.org/mongo-driver/v2/mongo/options"

	mongostore "github.com/fssrepository/myscoutee-base/server/go/common/mongo"
	"github.com/fssrepository/myscoutee-base/server/go/domain/help/document"
)

func HasScreen(ctx context.Context, db *mongo.Database, screen string) (bool, error) {
	c := db.Collection(document.HelpCenterGuideFieldCollection)
	filter := bson.M{"screenKey": screen}
	n, err := c.CountDocuments(ctx, filter, options.Count().SetLimit(1))
	return n > 0, err
}

func GuideFields(ctx context.Context, db *mongo.Database, screen string) ([]document.HelpCenterGuideField, error) {
	c := db.Collection(document.HelpCenterGuideFieldCollection)
	filter := bson.M{"screenKey": screen}
	return mongostore.Find[document.HelpCenterGuideField](ctx, c, filter, options.Find().SetSort(bson.M{"order": 1}))
}
