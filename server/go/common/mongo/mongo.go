package mongo

import (
	"context"
	_ "embed"
	"fmt"
	"maps"
	"slices"
	"strings"

	"go.mongodb.org/mongo-driver/v2/bson"
	"go.mongodb.org/mongo-driver/v2/mongo"
	"go.mongodb.org/mongo-driver/v2/mongo/options"
)

// MongoID follows Spring Data @Id. Explicit @MongoId(STRING) fields use plain strings.
type MongoID string

func (id MongoID) MarshalBSONValue() (byte, []byte, error) {
	var value any = string(id)
	if oid, err := bson.ObjectIDFromHex(string(id)); err == nil {
		value = oid
	}
	t, b, e := bson.MarshalValue(value)
	return byte(t), b, e
}

func (id *MongoID) UnmarshalBSONValue(t byte, bytes []byte) error {
	v := bson.RawValue{Type: bson.Type(t), Value: bytes}
	if oid, ok := v.ObjectIDOK(); ok {
		*id = MongoID(oid.Hex())
		return nil
	}
	return v.Unmarshal((*string)(id))
}

//go:embed indexes.json
var indexData []byte

func EnsureIndexes(ctx context.Context, db *mongo.Database, collections ...string) error {
	return ensureIndexes(ctx, db, collections, nil, indexData)
}

func EnsureNamedIndexes(ctx context.Context, db *mongo.Database, collection string, names ...string) error {
	if len(names) == 0 {
		return nil
	}
	return ensureIndexes(ctx, db, []string{collection}, names, indexData)
}

func ensureIndexes(ctx context.Context, db *mongo.Database, collections, names []string, indexData []byte) error {
	var indexes map[string][]bson.D
	if err := bson.UnmarshalExtJSON(indexData, false, &indexes); err != nil {
		return err
	}
	if len(collections) == 0 {
		collections = slices.Sorted(maps.Keys(indexes))
	}
	for _, coll := range collections {
		models := indexes[coll]
		if len(names) > 0 {
			models = slices.DeleteFunc(models, func(model bson.D) bool {
				for _, field := range model {
					if field.Key == "name" {
						name, _ := field.Value.(string)
						return !slices.Contains(names, name)
					}
				}
				return true
			})
		}
		if len(models) == 0 || len(names) > 0 && len(models) != len(names) {
			return fmt.Errorf("missing MongoDB indexes for %s", coll)
		}
		if err := db.RunCommand(ctx, bson.D{{Key: "createIndexes", Value: coll}, {Key: "indexes", Value: models}}).Err(); err != nil {
			return err
		}
	}
	return nil
}

func DeleteByAnyField(ctx context.Context, db *mongo.Database, collection, user string, fields ...string) error {
	if strings.TrimSpace(user) == "" || strings.TrimSpace(collection) == "" {
		return nil
	}
	var clauses bson.A
	for _, f := range fields {
		if strings.TrimSpace(f) != "" {
			clauses = append(clauses, bson.M{f: user})
		}
	}
	if len(clauses) == 0 {
		return nil
	}
	_, err := db.Collection(collection).DeleteMany(ctx, bson.M{"$or": clauses})
	return err
}

func Anonymize(ctx context.Context, db *mongo.Database, collection, user string, fields ...string) error {
	if strings.TrimSpace(user) == "" || strings.TrimSpace(collection) == "" {
		return nil
	}
	for _, f := range fields {
		if strings.TrimSpace(f) == "" {
			continue
		}
		if _, err := db.Collection(collection).UpdateMany(ctx, bson.M{f: user}, bson.M{"$set": bson.M{f: "deleted-user"}}); err != nil {
			return err
		}
	}
	return nil
}

// PageTotal uses the raw row count. An empty page past the start cannot tell
// us how many records remain after deletions.
func PageTotal(ctx context.Context, c *mongo.Collection, filter any, offset, limit int64, rows int) (int64, error) {
	if int64(rows) < limit && (offset == 0 || rows > 0) {
		return offset + int64(rows), nil
	}
	return c.CountDocuments(ctx, filter)
}

func Find[T any](ctx context.Context, c *mongo.Collection, filter any, opt ...options.Lister[options.FindOptions]) ([]T, error) {
	cur, err := c.Find(ctx, filter, opt...)
	if err != nil {
		return nil, err
	}
	rows := []T{}
	err = cur.All(ctx, &rows)
	return rows, err
}

func One[T any](row *mongo.SingleResult) (*T, error) {
	var item T
	if err := row.Decode(&item); err != nil {
		if err == mongo.ErrNoDocuments {
			return nil, nil
		}
		return nil, err
	}
	return &item, nil
}

// Paginate only after authorization, preserving the original sort order.
func OwnerScoped[T any](ctx context.Context, c *mongo.Collection, filter, sort bson.D, skip, limit int, owner func(T) string, selectOwners func(context.Context, []string) (map[string]bool, error)) ([]T, error) {
	opts := options.Find().SetBatchSize(1000)
	if len(sort) > 0 {
		opts.SetSort(sort)
	}
	cur, err := c.Find(ctx, filter, opts)
	if err != nil {
		return nil, err
	}
	defer cur.Close(ctx)
	result := []T{}
	for {
		var batch []T
		var owners []string
		seen := map[string]bool{}
		for len(batch) < 1000 && cur.Next(ctx) {
			var item T
			if err := cur.Decode(&item); err != nil {
				return nil, err
			}
			batch = append(batch, item)
			id := owner(item)
			if !seen[id] {
				owners = append(owners, id)
				seen[id] = true
			}
		}
		if cur.Err() != nil {
			return nil, cur.Err()
		}
		if len(batch) == 0 {
			return result, nil
		}
		accepted, err := selectOwners(ctx, owners)
		if err != nil {
			return nil, err
		}
		for _, item := range batch {
			if !accepted[owner(item)] {
				continue
			}
			if skip > 0 {
				skip--
				continue
			}
			result = append(result, item)
			if limit > 0 && len(result) == limit {
				return result, nil
			}
		}
	}
}
