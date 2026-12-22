package controller

import (
	"context"
	"math"
	"net/http"
	"os"
	"strconv"
	"strings"

	"go.mongodb.org/mongo-driver/v2/bson"
	"go.mongodb.org/mongo-driver/v2/mongo"

	"github.com/fssrepository/myscoutee-base/server/go/common/bootstrap"
	localization "github.com/fssrepository/myscoutee-base/server/go/domain/localization/service"
)

type Coordinates struct {
	Latitude  *float64 `json:"latitude"`
	Longitude *float64 `json:"longitude"`
}

type point struct{ lat, lon float64 }

func (p *Coordinates) valid() bool {
	return p != nil && p.Latitude != nil && p.Longitude != nil && math.Abs(*p.Latitude) <= 90 && math.Abs(*p.Longitude) <= 180
}

func (p *Coordinates) point() point { return point{*p.Latitude, *p.Longitude} }

// Keep each geo lookup indexed, returning only the best partition for each point.
func partitions(ctx context.Context, db *mongo.Database, points []point) (map[point]string, error) {
	result := map[point]string{}
	for start := 0; start < len(points); start += 128 {
		pipeline := bson.A{}
		for i, p := range points[start:min(start+128, len(points))] {
			branch := bson.A{
				bson.M{"$match": bson.M{"geometry": bson.M{"$geoIntersects": bson.M{"$geometry": bson.M{"type": "Point", "coordinates": bson.A{p.lon, p.lat}}}}}},
				bson.M{"$sort": bson.M{"specificity": -1}}, bson.M{"$limit": 1},
				bson.M{"$project": bson.M{"_id": 0, "partitionKey": 1, "index": bson.M{"$literal": start + i}}},
			}
			if i == 0 {
				pipeline = branch
			} else {
				pipeline = append(pipeline, bson.M{"$unionWith": bson.M{"coll": "countryPartitions", "pipeline": branch}})
			}
		}
		cur, err := db.Collection("countryPartitions").Aggregate(ctx, pipeline)
		if err != nil {
			return nil, err
		}
		var rows []struct {
			Index int
			Key   string `bson:"partitionKey"`
		}
		if err := cur.All(ctx, &rows); err != nil {
			return nil, err
		}
		for _, row := range rows {
			result[points[row.Index]] = row.Key
		}
	}
	return result, nil
}

func gated() bool { return !strings.EqualFold(os.Getenv("AUTH_REGION_SECURITY_ENABLED"), "false") }
func eligibility(db bootstrap.Databases, labels map[*mongo.Database]*localization.Cache) http.HandlerFunc {
	return func(w http.ResponseWriter, r *http.Request) {
		q := r.URL.Query()
		lat, lon := q.Get("latitude"), q.Get("longitude")
		var coords *Coordinates
		if lat != "" || lon != "" {
			a, e1 := strconv.ParseFloat(lat, 64)
			b, e2 := strconv.ParseFloat(lon, 64)
			coords = &Coordinates{&a, &b}
			if e1 != nil || e2 != nil || !coords.valid() {
				w.WriteHeader(400)
				return
			}
		}
		database := db.For(r)
		result, err := LocationEligibility(r.Context(), database, coords, labels[database], r.Header.Get("Accept-Language"))
		if err != nil {
			w.WriteHeader(500)
			return
		}
		bootstrap.JSON(w, 200, result)
	}
}

func LocationEligibility(ctx context.Context, db *mongo.Database, coords *Coordinates, labels *localization.Cache, accept string) (map[string]any, error) {
	enabled := gated()
	var key, message any
	if enabled && coords != nil {
		if coords.valid() {
			p := coords.point()
			found, err := partitions(ctx, db, []point{p})
			if err != nil {
				return nil, err
			}
			if k := found[p]; strings.TrimSpace(k) != "" {
				key = k
			}
		}
		if key == nil {
			message = labels.Messages(ctx, accept).RequestMessage(accept, "account.login.region.unavailable")
		}
	}
	return map[string]any{"eligible": !enabled || key != nil, "partitionKey": key, "message": message, "securityGateEnabled": enabled, "locationRequired": enabled && coords == nil}, nil
}
