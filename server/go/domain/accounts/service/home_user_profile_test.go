package service

import (
	"encoding/json"
	"strings"
	"testing"

	"go.mongodb.org/mongo-driver/v2/bson"
)

func TestProfileAndRealtimePrivacy(t *testing.T) {
	u := bson.M{"userId": "alice", "contactRequestsPending": int32(2), "name": "Alice", "email": "private-email", "admin": true, "operator": true, "firebaseUid": "private-identity",
		"notificationPreferences": bson.M{"muted": true, "token": "private-token"},
		"locationCoordinates":     bson.M{"latitude": 1, "longitude": 2, "address": "private-address"},
		"devices":                 bson.A{bson.M{"deviceId": "phone", "notificationsEnabled": true, "token": "private-push"}},
		"activities":              bson.M{"chats": int32(3), "notifications": -1, "chat": bson.M{"supportCases": bson.M{"all": int64(1 << 32)}}}}
	p := Principal{User: u}
	for _, tc := range []struct{ mode, want string }{{"", "lite"}, {"unknown", "lite"}, {"advanced", "advanced"}} {
		u["interfaceMode"] = tc.mode
		profile := p.Profile("alice")
		if profile["id"] != "alice" || profile["admin"] != false || profile["operator"] != false || profile["interfaceMode"] != tc.want {
			t.Fatal("incorrect profile or privileges")
		}
		counters := profile["activities"].(bson.M)
		if counters["contactRequestsPending"] != 2 || profile["counterOverrides"].(bson.M)["contactRequestsPending"] != 2 || counters["chats"] != 3 || counters["notifications"] != 0 || counters["chat"].(bson.M)["supportCases"].(bson.M)["all"] != 2147483647 {
			t.Fatalf("counters %v", counters)
		}
		snapshot := RealtimeSnapshot(u)
		devices := snapshot["notificationDevices"].(bson.A)
		if len(devices) != 1 || devices[0].(bson.M)["deviceId"] != "phone" || devices[0].(bson.M)["notificationsEnabled"] != true {
			t.Fatal("missing device preference")
		}
		data, err := json.Marshal([]bson.M{profile, snapshot})
		if err != nil || strings.Contains(string(data), "private-") {
			t.Fatal("private details leaked")
		}
	}
}

func TestProfileVisibilityRoundTrip(t *testing.T) {
	for visibility, code := range map[string]string{"public": "A", "friends only": "F", "inactive": "I"} {
		user := ProfileState(nil, bson.M{"profileStatus": visibility})
		p := Principal{User: user}
		for _, data := range []bson.M{p.Profile(""), RealtimeSnapshot(user), ProfileState(user, nil)} {
			if _, exists := data["profileType"]; exists || data["profileStatus"] != visibility || user["status"] != code {
				t.Fatal(data)
			}
		}
		deleted := ProfileState(user, bson.M{"profileStatus": "deleted"})
		if deleted["previousProfileStatus"] != visibility {
			t.Fatal(deleted)
		}
	}
}

func TestProfileFallbackAndVisibility(t *testing.T) {
	p := Principal{Operator: true}
	p.UserID = "operator"
	if p.Profile("alice") != nil || p.Profile("")["name"] != "Operator" {
		t.Fatal("operator fallback crossed profile boundary")
	}
	p.Operator = false
	if p.Profile("") != nil {
		t.Fatal("member without profile")
	}
	p.Admin = true
	p.Email = "Alex.Smith@example.org"
	if p.Profile("")["name"] != "Alex Smith" {
		t.Fatal("admin display name")
	}
	for _, tc := range []struct{ status, fallback, want string }{
		{"A", "blocked", "blocked"}, {"A", "onboarding", "onboarding"}, {"D", "", "deleted"}, {"F", "", "friends only"}, {"I", "", "inactive"}, {"B", "", "blocked"}, {"A", "", "public"},
	} {
		if status := ProfileStatus(tc.status, tc.fallback); status != tc.want {
			t.Errorf("%+v got %s", tc, status)
		}
	}
}

func TestProfileStatusTransitionsAndIncompleteFields(t *testing.T) {
	if got := ProfileStrings(bson.A{false, " ", " a "}); len(got) != 1 || got[0] != "a" || Count(3.9) != 3 {
		t.Fatal(got)
	}
	if (&Principal{Admin: true}).Profile("") != nil {
		t.Fatal("anonymous admin profile")
	}
	if got := RealtimeSnapshot(bson.M{"devices": bson.A{nil}}); len(got["notificationDevices"].(bson.A)) != 0 {
		t.Fatal(got)
	}
	for _, status := range []string{"deleted", "onboarding"} {
		got := ProfileState(nil, bson.M{"profileStatus": status})
		if got["deletedAtIso"] == nil || got["accountPurgePendingCounterTracked"] != true {
			t.Fatal(got)
		}
	}
	restored := ProfileState(bson.M{"status": "D", "previousProfileStatus": "public"}, bson.M{"profileStatus": "blocked"})
	if restored["status"] != "B" || restored["previousProfileStatus"] != "" || restored["deletedAtIso"] != nil {
		t.Fatal(restored)
	}
	deleted := ProfileState(bson.M{"status": "A"}, bson.M{"profileStatus": "deleted", "deletedAtIso": "original"})
	if deleted["deletedAtIso"] != "original" {
		t.Fatal(deleted)
	}
}

func TestUnknownProfileStatusPreservesExistingCode(t *testing.T) {
	for current, want := range map[string]string{"I": "I", "": "A"} {
		if got := statusCode("unknown", current); got != want {
			t.Fatal(current, got, want)
		}
	}
}
