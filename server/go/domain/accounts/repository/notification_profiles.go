package repository

import (
	"context"
	"math"
	"strings"

	"go.mongodb.org/mongo-driver/v2/bson"
	"go.mongodb.org/mongo-driver/v2/mongo"
	"go.mongodb.org/mongo-driver/v2/mongo/options"

	store "github.com/fssrepository/myscoutee-base/server/go/common/mongo"
	"github.com/fssrepository/myscoutee-base/server/go/common/util"
	"github.com/fssrepository/myscoutee-base/server/go/domain/accounts/api"
)

func (p NotificationProfiles) Recipients(ctx context.Context, ids []string) ([]api.Recipient, error) {
	if len(ids) == 0 {
		return []api.Recipient{}, nil
	}
	docs, err := store.Find[bson.M](ctx, p.DB.Collection("users"), bson.M{"userId": bson.M{"$in": ids}}, options.Find().SetProjection(bson.M{"userId": 1, "accountUserId": 1, "workspaceGroupId": 1, "locationCoordinates": 1, "devices": 1, "blockedUserIds": 1}))
	if err != nil {
		return nil, err
	}
	rows := make([]api.Recipient, 0, len(docs))
	for _, doc := range docs {
		rows = append(rows, NotificationRecipient(doc))
	}
	return rows, nil
}

func NotificationRecipient(u bson.M) api.Recipient {
	var r api.Recipient
	r.UserID, _ = u["userId"].(string)
	blocked, _ := u["blockedUserIds"].(bson.A)
	for _, v := range blocked {
		if id, ok := v.(string); ok {
			r.BlockedUserIDs = append(r.BlockedUserIDs, id)
		}
	}
	r.AccountUserID, _ = u["accountUserId"].(string)
	r.WorkspaceGroupID, _ = u["workspaceGroupId"].(string)
	location, _ := u["locationCoordinates"].(bson.M)
	finite := func(v any) bool {
		switch n := v.(type) {
		case int32, int64:
			return true
		case float64:
			return !math.IsInf(n, 0) && !math.IsNaN(n)
		}
		return false
	}
	r.HasDeliveryLocation = finite(location["latitude"]) && finite(location["longitude"])
	list, _ := u["devices"].(bson.A)
	r.Devices = make([]api.Device, 0, len(list))
	for _, raw := range list {
		d, ok := raw.(bson.M)
		if !ok {
			continue
		}
		field := func(k string) string { s, _ := d[k].(string); return strings.TrimSpace(s) }
		target, err := api.Destination(field("firebaseToken"), field("huaweiToken"))
		if err == nil {
			r.Devices = append(r.Devices, api.Device{DeviceID: field("deviceId"), Token: target.DeliveryAddress(field("platform")), Enabled: d["notificationsEnabled"] == true})
		}
	}
	return r
}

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
