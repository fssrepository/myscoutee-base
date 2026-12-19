package repository

import (
	"context"

	"go.mongodb.org/mongo-driver/v2/bson"
	"go.mongodb.org/mongo-driver/v2/mongo"

	mongostore "github.com/fssrepository/myscoutee-base/server/go/common/mongo"
	"github.com/fssrepository/myscoutee-base/server/go/domain/localization/document"
)

func BundleVersion(ctx context.Context, db *mongo.Database, lang string) (*document.I18nBundle, error) {
	c := db.Collection(document.I18nBundleCollection)
	filter := bson.M{"lang": lang}
	return mongostore.One[document.I18nBundle](c.FindOne(ctx, filter))
}

func LanguageMessages(ctx context.Context, db *mongo.Database, lang string) ([]document.I18nMessage, error) {
	c := db.Collection(document.I18nMessageCollection)
	filter := bson.M{"lang": lang}
	return mongostore.Find[document.I18nMessage](ctx, c, filter)
}
