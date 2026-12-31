package service

import (
	"context"
	"strings"
	"time"

	"go.mongodb.org/mongo-driver/v2/bson"
	"go.mongodb.org/mongo-driver/v2/mongo"
	"go.mongodb.org/mongo-driver/v2/mongo/options"

	store "github.com/fssrepository/myscoutee-base/server/go/common/mongo"
	"github.com/fssrepository/myscoutee-base/server/go/common/util"
	"github.com/fssrepository/myscoutee-base/server/go/domain/accounts/api"
)

type Devices struct{ DB *mongo.Database }

var _ api.AccountDevices = Devices{}

// Compare the previous devices array so concurrent registrations cannot erase
// each other or overwrite unrelated profile changes.
func (d Devices) update(ctx context.Context, user string, change func(bson.A) (bson.A, error)) error {
	users := d.DB.Collection("users")
	for {
		result := users.FindOne(ctx, bson.M{"userId": user}, options.FindOne().SetProjection(bson.M{"devices": 1}))
		row, err := store.One[bson.M](result)
		if err != nil || row == nil {
			return err
		}
		before, _ := (*row)["devices"].(bson.A)
		next, err := change(before)
		if err != nil || next == nil {
			return err
		}
		matched, err := replaceDevices(ctx, users, result, next)
		if err != nil || matched {
			return err
		}
	}
}

func replaceDevices(ctx context.Context, users *mongo.Collection, result *mongo.SingleResult, next bson.A) (bool, error) {
	// Mongo compares embedded documents in field order. Re-encoding a Go map
	// can reorder device fields and defeat the atomic comparison indefinitely.
	raw, err := result.Raw()
	if err != nil {
		return false, err
	}
	var devices any
	if v := raw.Lookup("devices"); v.Type != 0 {
		devices = v
	}
	updated, err := users.UpdateOne(ctx, bson.M{"_id": raw.Lookup("_id"), "devices": devices}, bson.M{"$set": bson.M{"devices": next}})
	return err == nil && updated.MatchedCount > 0, err
}

func deviceDestination(device bson.M) (api.PushDestination, error) {
	return api.Destination(field(device, "firebaseToken"), field(device, "huaweiToken"))
}

func (d Devices) Register(ctx context.Context, user, id, token, platform string, enabled *bool) error {
	firebase, huawei := token, ""
	if platform == api.HuaweiPlatform {
		firebase, huawei = "", token
	}
	target, err := api.Destination(firebase, huawei)
	if err != nil {
		return err
	}
	address := target.Address()
	return d.update(ctx, user, func(before bson.A) (bson.A, error) {
		next := append(bson.A{}, before...)
		at := len(before)
		for i, item := range before {
			dev, ok := item.(bson.M)
			if !ok {
				continue
			}
			if id != "" && id == field(dev, "deviceId") {
				at = i
				break
			}
			old, err := deviceDestination(dev)
			if err != nil {
				return nil, err
			}
			if address != "" && old.Address() == address {
				at = i
				break
			}
		}
		now := util.ISO(time.Now())
		record := bson.M{"deviceId": util.FirstNonBlank(id, util.NameUUID(address)), "platform": strings.TrimSpace(platform), "notificationsEnabled": enabled == nil || *enabled, "lastRegisteredAtIso": now, "lastSeenAtIso": now}
		if target.Huawei {
			record["huaweiToken"] = target.Token
		} else {
			record["firebaseToken"] = target.Token
		}
		if at < len(next) {
			next[at] = record
		} else {
			next = append(next, record)
		}
		return next, nil
	})
}

func (d Devices) Remove(ctx context.Context, user, id, address string) error {
	return d.update(ctx, user, func(before bson.A) (bson.A, error) {
		retained := bson.A{}
		for _, item := range before {
			dev, ok := item.(bson.M)
			if !ok {
				continue
			}
			if id != "" && id != field(dev, "deviceId") {
				retained = append(retained, dev)
				continue
			}
			old, err := deviceDestination(dev)
			if err != nil {
				return nil, err
			}
			if address != "" && address != old.Address() || address == "" && id == "" {
				retained = append(retained, dev)
			}
		}
		if len(retained) == len(before) {
			return nil, nil
		}
		return retained, nil
	})
}

// Re-read after delivery so a provider rejection cannot delete a replacement registration.
func (d Devices) RemoveInvalid(ctx context.Context, users []string, invalid map[string]bool) (int, int, error) {
	removed, changed := 0, 0
	if len(invalid) == 0 {
		return 0, 0, nil
	}
	for _, user := range users {
		n := 0
		err := d.update(ctx, user, func(before bson.A) (bson.A, error) {
			n = 0
			retained := make(bson.A, 0, len(before))
			for _, raw := range before {
				dev, _ := raw.(bson.M)
				target, err := deviceDestination(dev)
				if err == nil && invalid[target.DeliveryAddress(field(dev, "platform"))] {
					n++
					continue
				}
				retained = append(retained, raw)
			}
			if n == 0 {
				return nil, nil
			}
			return retained, nil
		})
		if err != nil {
			return removed, changed, err
		}
		if n > 0 {
			removed += n
			changed++
		}
	}
	return removed, changed, nil
}
