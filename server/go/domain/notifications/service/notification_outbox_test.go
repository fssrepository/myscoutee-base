package service

import (
	"testing"

	"go.mongodb.org/mongo-driver/v2/bson"

	"github.com/fssrepository/myscoutee-base/server/go/domain/accounts/api"
	"github.com/fssrepository/myscoutee-base/server/go/domain/accounts/repository"
)

func TestDeviceSnapshot(t *testing.T) {
	profile := bson.M{"locationCoordinates": bson.M{"latitude": 48.12, "longitude": 17.10}, "devices": bson.A{
		bson.M{"deviceId": "phone", "platform": "ios-native", "firebaseToken": "sample-registration", "notificationsEnabled": true},
		bson.M{"deviceId": "muted", "firebaseToken": "must-not-be-saved", "notificationsEnabled": false},
		bson.M{"deviceId": "other", "huaweiToken": "other-provider", "notificationsEnabled": true},
	}}
	const expected = "7b3a42c8356020f6ca71599a21d3c37987cb179e9b5415eca8aeb92cd12dfc9a"
	if got := deliveryDevices(repository.NotificationRecipient(profile), true, false); len(got) != 1 || got["phone"] != expected {
		t.Fatal("expected only the digest of the registered iOS delivery address")
	}
	requested := true
	item := &pushItem{FirebaseDeliveryRequested: &requested, FirebaseDevices: map[string]map[string]string{"u": {"phone": expected}}}
	targets := func(done map[string]bool) int {
		return len(pushDestinations(item, []string{"u"}, map[string]api.Recipient{"u": repository.NotificationRecipient(profile)}, done)[2])
	}
	if targets(nil) != 1 || targets(map[string]bool{expected: true}) != 0 {
		t.Fatal("delivery must skip completed devices")
	}
	profile["devices"].(bson.A)[0].(bson.M)["firebaseToken"] = "rotated"
	if targets(nil) != 0 {
		t.Fatal("a replacement device cannot receive a pending message")
	}
	delete(profile, "locationCoordinates")
	if len(deliveryDevices(repository.NotificationRecipient(profile), true, true)) != 0 {
		t.Fatal("devices require a delivery location")
	}
}
