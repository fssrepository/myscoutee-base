package controller

import (
	"context"
	"net/http"

	"github.com/fssrepository/myscoutee-base/server/go/domain/chat/mapper"
	"github.com/fssrepository/myscoutee-base/server/go/domain/integrations/config"
	"github.com/fssrepository/myscoutee-base/server/go/domain/integrations/service"
	"go.mongodb.org/mongo-driver/v2/bson"
	"go.mongodb.org/mongo-driver/v2/mongo"
)

type ProductCapabilities func(ctx context.Context, db *mongo.Database, profile bson.M, read bool) (operations []string, inviteGroups []bson.M, status int)

func (c Config) connect(client *config.Client, r *http.Request) (bson.M, int) {
	ops := []string{}
	invites := []bson.M{}
	read := client.AccessMode.AllowsRead()
	if client.Admin || client.Operator {
		if read && client.Admin {
			ops = append(ops, "adminOverview")
		}
		if read && client.Operator && c.Capabilities != nil {
			ops = append(ops, "operatorMeasurements", "operatorRevenueReports")
		}
	} else if c.Capabilities != nil {
		var status int
		ops, invites, status = c.Capabilities(r.Context(), client.Accounts.DB, client.Profile, read)
		if status != 200 {
			return nil, status
		}
	} else if read {
		ops = service.PersonalReadOperations()
	}
	return bson.M{"connected": true, "maxBatchSize": service.MaxBatch, "profileId": client.OwnerUserID, "profileName": client.Profile["name"],
		"groupId": mapper.Nullable(mapper.Text(client.Profile, "workspaceGroupId")), "groupName": mapper.Nullable(client.GroupName),
		"operations": ops, "inviteGroups": invites, "accessMode": client.AccessMode}, 200
}
