package controller

import (
	"context"
	accounts "github.com/fssrepository/myscoutee-base/server/go/domain/accounts/service"
	chat "github.com/fssrepository/myscoutee-base/server/go/domain/chat/service"
	"github.com/fssrepository/myscoutee-base/server/go/domain/integrations/config"
	"github.com/fssrepository/myscoutee-base/server/go/domain/integrations/service"
	"go.mongodb.org/mongo-driver/v2/bson"
	"go.mongodb.org/mongo-driver/v2/mongo"
	"net/http"
)

func (c Config) adminOverview(client *config.Client, r *http.Request) (bson.M, int) {
	if client.Scope != service.Admin && (!client.Admin || !client.AccessMode.AllowsRead() || !config.ActiveAdmin(client.Profile)) {
		return nil, 403
	}
	result, err := adminOverview(r.Context(), client.Accounts.DB, client.Profile, c.AdminStatistics)
	if err != nil {
		return nil, 503
	}
	return result, 200
}

type AdminStatistics func(context.Context, *mongo.Database) (stats bson.M, reports, feedback int64, err error)

func adminOverview(ctx context.Context, db *mongo.Database, profile bson.M, statistics AdminStatistics) (bson.M, error) {
	id, _ := profile["userId"].(string)
	activity, _ := profile["activities"].(bson.M)
	messages, _ := activity["chat"].(bson.M)
	version, err := (chat.Directory{DB: db}).UnreadVersion(ctx, id)
	if err != nil {
		return nil, err
	}
	attention := bson.M{"unreadMessages": accounts.Count(messages["all"]), "unreadVersion": version, "failedJobs": accounts.Count(activity["adminJobs"])}
	overview := bson.M{"attention": attention}
	if statistics != nil {
		stats, reports, feedback, err := statistics(ctx, db)
		if err != nil {
			return nil, err
		}
		support, _ := messages["supportCases"].(bson.M)
		attention["unresolvedReports"] = reports
		attention["unresolvedFeedback"] = feedback
		attention["supportCases"] = accounts.Count(support["pending"]) + accounts.Count(support["warned"]) + accounts.Count(support["picked"])
		overview["statistics"] = stats
	}
	return overview, nil
}
