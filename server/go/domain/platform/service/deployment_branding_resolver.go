package service

import (
	"context"
	"errors"
	"strings"

	"go.mongodb.org/mongo-driver/v2/bson"
	"go.mongodb.org/mongo-driver/v2/mongo"
	"go.mongodb.org/mongo-driver/v2/mongo/options"

	"github.com/fssrepository/myscoutee-base/server/go/domain/platform/api"
)

func Branding(ctx context.Context, db *mongo.Database) (api.ResolvedDeploymentBranding, error) {
	var config struct {
		Branding api.ResolvedDeploymentBranding `bson:"branding"`
	}
	err := db.Collection("deploymentConfigurations").FindOne(ctx, bson.M{"_id": "deployment-configuration"}, options.FindOne().SetProjection(bson.M{"branding": 1})).Decode(&config)
	if errors.Is(err, mongo.ErrNoDocuments) {
		return api.ResolvedDeploymentBranding{}, nil
	}
	b := config.Branding
	b.ProductName = strings.TrimSpace(b.ProductName)
	b.LogoURL = strings.TrimSpace(b.LogoURL)
	b.Revision = max(0, b.Revision)
	return b, err
}
