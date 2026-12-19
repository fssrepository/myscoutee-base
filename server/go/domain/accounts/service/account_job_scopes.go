package service

import (
	"context"
	store "github.com/fssrepository/myscoutee-base/server/go/common/mongo"
	notifications "github.com/fssrepository/myscoutee-base/server/go/domain/notifications/service"
	"go.mongodb.org/mongo-driver/v2/bson"
	"go.mongodb.org/mongo-driver/v2/mongo"
	"go.mongodb.org/mongo-driver/v2/mongo/options"
)

// Match any included workspace, or none of the registered workspaces for the default job.
func MatchingOwners(ctx context.Context, db *mongo.Database, routing notifications.Routing, group *string, ids []string) (map[string]bool, error) {
	type row struct {
		Owner     string `bson:"userId"`
		Workspace string `bson:"workspaceGroupId"`
	}
	rows, err := store.Find[row](ctx, db.Collection("users"), bson.M{"userId": bson.M{"$in": ids}}, options.Find().SetProjection(bson.M{"userId": 1, "workspaceGroupId": 1}))
	if err != nil {
		return nil, err
	}
	var workspaces []string
	for _, u := range rows {
		if u.Workspace != "" {
			workspaces = append(workspaces, u.Workspace)
		}
	}
	var spaces map[string]notifications.Workspace
	if routing.Workspaces != nil && len(workspaces) > 0 {
		spaces, err = routing.Workspaces(ctx, db, workspaces)
		if err != nil {
			return nil, err
		}
	}
	owners := map[string]bool{}
	for _, u := range rows {
		base := spaces[u.Workspace].BaseID
		owners[u.Owner] = owners[u.Owner] || base != "" && (group == nil || *group == base)
	}
	if group == nil {
		for id, found := range owners {
			owners[id] = !found
		}
	}
	return owners, nil
}
