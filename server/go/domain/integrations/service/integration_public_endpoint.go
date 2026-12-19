package service

import (
	"cmp"
	"context"
	"errors"
	"go.mongodb.org/mongo-driver/v2/bson"
	"go.mongodb.org/mongo-driver/v2/mongo"
	"go.mongodb.org/mongo-driver/v2/mongo/options"
	"net/url"
	"os"
	"strings"
)

type Endpoint struct{ BaseURL, Origin string }

func (e Endpoint) Resource() string { return e.Origin + "/mcp/private" }

func ResolveEndpoint(ctx context.Context, db *mongo.Database) (Endpoint, error) {
	var row struct {
		Integration struct {
			URL string `bson:"publicBaseUrl"`
		} `bson:"integration"`
	}
	err := db.Collection("deploymentConfigurations").FindOne(ctx, bson.M{"_id": "deployment-configuration"}, options.FindOne().SetProjection(bson.M{"integration.publicBaseUrl": 1})).Decode(&row)
	if err != nil && !errors.Is(err, mongo.ErrNoDocuments) {
		return Endpoint{}, err
	}
	fallback := "http://localhost/api/integrations/v1"
	if os.Getenv("SPRING_PROFILES_ACTIVE") == "prod" {
		fallback = "https://localhost/api/integrations/v1"
	}
	base := strings.TrimRight(cmp.Or(strings.TrimSpace(row.Integration.URL), strings.TrimSpace(os.Getenv("INTEGRATION_PUBLIC_BASE_URL")), fallback), "/")
	u, err := url.Parse(base)
	if err != nil || !RedirectURI(base) {
		return Endpoint{}, errors.New("invalid integration endpoint")
	}
	return Endpoint{BaseURL: base, Origin: u.Scheme + "://" + u.Host}, nil
}
