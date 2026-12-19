package repository

import (
	"context"
	"strings"

	"go.mongodb.org/mongo-driver/v2/bson"
	"go.mongodb.org/mongo-driver/v2/mongo"
	"go.mongodb.org/mongo-driver/v2/mongo/options"

	store "github.com/fssrepository/myscoutee-base/server/go/common/mongo"
	"github.com/fssrepository/myscoutee-base/server/go/common/util"
	"github.com/fssrepository/myscoutee-base/server/go/domain/accounts/api"
)

func RoleRecipients(ctx context.Context, db *mongo.Database, emails []string) ([]api.RoleRecipient, error) {
	if len(emails) == 0 {
		return nil, nil
	}
	type profile struct {
		api.RoleRecipient `bson:",inline"`
		Workspace         string `bson:"workspaceGroupId"`
	}
	rows, err := store.Find[profile](ctx, db.Collection("users"), bson.M{"email": bson.M{"$in": emails}, "status": bson.M{"$ne": "D"}}, options.Find().SetProjection(bson.M{"userId": 1, "email": 1, "operator": 1, "workspaceGroupId": 1}))
	if err != nil {
		return nil, err
	}
	var recipients []api.RoleRecipient
	for _, row := range rows {
		if strings.TrimSpace(row.Workspace) == "" && row.UserID != "" {
			recipients = append(recipients, row.RoleRecipient)
		}
	}
	return recipients, nil
}

type NotificationProfiles struct{ DB *mongo.Database }

func (p NotificationProfiles) Senders(ctx context.Context, ids []string) ([]api.Sender, error) {
	type profile struct {
		ID     string `bson:"userId"`
		Name   string
		Images []string
	}
	out := []api.Sender{}
	if len(ids) == 0 {
		return out, nil
	}
	rows, err := store.Find[profile](ctx, p.DB.Collection("users"), bson.M{"userId": bson.M{"$in": ids}}, options.Find().SetProjection(bson.M{"userId": 1, "name": 1, "images": 1}))
	if err != nil {
		return nil, err
	}
	for _, u := range rows {
		out = append(out, api.Sender{UserID: u.ID, Name: u.Name, AvatarURL: util.FirstNonBlank(u.Images...)})
	}
	return out, nil
}
func (p NotificationProfiles) Muted(ctx context.Context, id string) (bool, error) {
	row, err := store.One[bson.M](p.DB.Collection("users").FindOne(ctx, bson.M{"userId": id}, options.FindOne().SetProjection(bson.M{"notificationPreferences.muted": 1})))
	if row == nil || err != nil {
		return false, err
	}
	pref, _ := (*row)["notificationPreferences"].(bson.M)
	return pref["muted"] == true, nil
}
func (p NotificationProfiles) SetMuted(ctx context.Context, id string, muted bool) error {
	_, err := p.DB.Collection("users").UpdateOne(ctx, bson.M{"userId": id}, bson.M{"$set": bson.M{"notificationPreferences.muted": muted}})
	return err
}
func (p NotificationProfiles) IncrementUnreadCounter(ctx context.Context, id string, delta int32) error {
	if delta == 0 {
		return nil
	}
	_, err := p.DB.Collection("users").UpdateOne(ctx, bson.M{"userId": id}, bson.M{"$inc": bson.M{"activities.notifications": delta}})
	return err
}
