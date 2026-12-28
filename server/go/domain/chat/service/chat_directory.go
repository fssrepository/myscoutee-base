package service

import (
	"context"
	"strings"

	"go.mongodb.org/mongo-driver/v2/bson"
	"go.mongodb.org/mongo-driver/v2/mongo"
	"go.mongodb.org/mongo-driver/v2/mongo/options"

	store "github.com/fssrepository/myscoutee-base/server/go/common/mongo"
	"github.com/fssrepository/myscoutee-base/server/go/domain/chat/api"
)

type Directory struct{ DB *mongo.Database }

var _ api.ChatDirectory = Directory{}

func (d Directory) UnreadVersion(ctx context.Context, owner string) (string, error) {
	var row struct {
		Date string `bson:"dateIso"`
	}
	err := d.DB.Collection(api.ChatCollection).FindOne(ctx, bson.M{"ownerUserId": owner, "unread": bson.M{"$gt": 0}, "lastSenderId": bson.M{"$ne": owner}}, options.FindOne().SetProjection(bson.M{"dateIso": 1}).SetSort(bson.D{{Key: "dateIso", Value: -1}})).Decode(&row)
	if err == mongo.ErrNoDocuments {
		return "", nil
	}
	return row.Date, err
}

func (d Directory) FindByOwnerUserIDAndChatID(ctx context.Context, owner, id string) (*api.Chat, error) {
	return store.One[api.Chat](d.DB.Collection(api.ChatCollection).FindOne(ctx, bson.M{"ownerUserId": owner, "id": id, "archivedAtIso": nil}))
}

func (d Directory) FindByChatID(ctx context.Context, id string) ([]api.Chat, error) {
	return store.Find[api.Chat](ctx, d.DB.Collection(api.ChatCollection), bson.M{"id": id, "archivedAtIso": nil})
}

func (d Directory) SupportCaseCounts(ctx context.Context, group string) (map[string]int32, error) {
	var scope any
	if group != "" {
		scope = group
	}
	rows, err := d.DB.Collection(api.ChatCollection).Aggregate(ctx, bson.A{
		bson.M{"$match": bson.M{"channelType": bson.M{"$in": bson.A{"appSupport", "supportCase"}}, "supportCase.status": bson.M{"$in": bson.A{"pending", "warned", "picked", "solved", "blocked"}}, "supportBaseGroupId": scope, "id": bson.M{"$type": "string", "$ne": ""}}},
		bson.M{"$group": bson.M{"_id": "$id", "status": bson.M{"$first": "$supportCase.status"}}},
		bson.M{"$group": bson.M{"_id": "$status", "count": bson.M{"$sum": 1}}},
	})
	if err != nil {
		return nil, err
	}
	defer rows.Close(ctx)
	result := map[string]int32{}
	for rows.Next(ctx) {
		var row struct {
			Status string `bson:"_id"`
			Count  int32  `bson:"count"`
		}
		if err = rows.Decode(&row); err != nil {
			return nil, err
		}
		result[strings.TrimSpace(row.Status)] = max(0, row.Count)
	}
	return result, rows.Err()
}
