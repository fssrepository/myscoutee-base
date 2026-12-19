package controller

import (
	"net/http"
	"strconv"
	"strings"

	"go.mongodb.org/mongo-driver/v2/bson"

	"github.com/fssrepository/myscoutee-base/server/go/domain/accounts/service"
)

func storedPartition(u bson.M, resolved string) any {
	if resolved != "" {
		return resolved
	}
	if key, ok := u["partitionKey"].(string); ok && strings.TrimSpace(key) != "" {
		return strings.TrimSpace(key)
	}
	for _, image := range service.ProfileStrings(u["images"]) {
		if strings.Contains(image, "randomuser.me/") {
			return "country:hu"
		}
	}
	return nil
}

// An unsupported pending location sample must not invalidate an admitted profile.
func loadedLocation(r *http.Request, a service.Accounts, p *service.Principal) int {
	q := r.URL.Query()
	if q.Get("latitude") == "" && q.Get("longitude") == "" {
		return 0
	}
	lat, e1 := strconv.ParseFloat(q.Get("latitude"), 64)
	lon, e2 := strconv.ParseFloat(q.Get("longitude"), 64)
	coords := &Coordinates{Latitude: &lat, Longitude: &lon}
	if e1 != nil || e2 != nil || !coords.valid() {
		return 400
	}
	selected := p.User
	id, _ := selected["userId"].(string)
	if id == "" {
		return 404
	}
	ctx := r.Context()
	if code := editStatus(r, a, p, id); code != 0 {
		return code
	}
	account := selected
	parent, _ := selected["accountUserId"].(string)
	if parent != "" {
		var err error
		account, err = a.FindUser(ctx, parent)
		if err != nil {
			return 503
		}
		if account == nil {
			return 404
		}
	}
	keys, err := partitions(ctx, a.DB, []point{coords.point()})
	if err != nil {
		return 503
	}
	key := keys[coords.point()]
	if gated() && key == "" {
		if account["locationCoordinates"] != nil {
			return 0
		}
		return 403
	}
	targets := []bson.M{account}
	if parent != "" {
		targets = append(targets, selected)
	}
	for _, u := range targets {
		position := bson.M{"latitude": lat, "longitude": lon}
		partition := storedPartition(u, key)
		_, err = a.DB.Collection("users").UpdateOne(ctx, bson.M{"userId": u["userId"]}, bson.M{"$set": bson.M{"locationCoordinates": position, "partitionKey": partition}})
		if err != nil {
			return 503
		}
		u["locationCoordinates"] = position
		u["partitionKey"] = partition
	}
	return 0
}
