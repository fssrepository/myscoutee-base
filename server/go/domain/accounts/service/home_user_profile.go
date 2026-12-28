package service

import (
	"cmp"
	"strings"
	"time"

	"go.mongodb.org/mongo-driver/v2/bson"

	"github.com/fssrepository/myscoutee-base/server/go/common/util"
)

func ProfileStatus(status, fallback string) string {
	switch fallback {
	case "blocked", "onboarding":
		return fallback
	}
	switch status {
	case "D":
		return "deleted"
	case "B":
		return "blocked"
	case "I":
		return "inactive"
	case "F":
		return "friends only"
	case "A":
		return "public"
	}
	return cmp.Or(fallback, "public")
}

func ProfileStrings(v any) []string {
	values, _ := v.(bson.A)
	out := make([]string, 0, len(values))
	for _, item := range values {
		if s, ok := item.(string); ok && strings.TrimSpace(s) != "" {
			out = append(out, strings.TrimSpace(s))
		}
	}
	return out
}

func Count(v any) int {
	switch n := v.(type) {
	case int:
		return max(0, n)
	case int32:
		return max(0, int(n))
	case int64:
		return max(0, int(min(n, 2147483647)))
	case float64:
		return max(0, int(n))
	}
	return 0
}

func Counters(source bson.M, fields string) bson.M {
	result := bson.M{}
	for _, k := range strings.Fields(fields) {
		result[k] = Count(source[k])
	}
	return result
}

func MenuCounters(user bson.M) bson.M {
	a, _ := user["activities"].(bson.M)
	c, _ := a["chat"].(bson.M)
	s, _ := c["supportCases"].(bson.M)
	out := Counters(a, "chats notifications")
	out["contactRequestsPending"] = Count(user["contactRequestsPending"])
	out["blockedCount"] = len(ProfileStrings(user["blockedUserIds"]))
	chat := Counters(c, "all appSupport contacts")
	chat["supportCases"] = Counters(s, "pending warned picked solved blocked all")
	out["chat"] = chat
	return out
}

// Only expose fields belonging to the public profile DTO. The stored document
// also contains private identity, device and moderation data.
func (p *Principal) Profile(requested string) bson.M {
	u := p.User
	if u == nil {
		if !p.Admin && !p.Operator || p.UserID == "" || strings.TrimSpace(requested) != "" {
			return nil
		}
		name := "Operator"
		if p.Admin {
			local, _, _ := strings.Cut(p.Email, "@")
			words := strings.FieldsFunc(local, func(r rune) bool { return !(r >= 'a' && r <= 'z' || r >= 'A' && r <= 'Z' || r >= '0' && r <= '9') })
			name = cmp.Or(strings.Join(words, " "), "Admin")
		}
		u = bson.M{"userId": p.UserID, "name": name, "initials": accountInitials(name), "gender": "man"}
	}
	result := bson.M{"id": field(u, "userId"), "admin": p.Admin, "operator": p.Operator, "completion": Count(u["completion"]), "interfaceMode": "lite", "locationCoordinates": nil, "images": ProfileStrings(u["images"]), "profileStatus": ProfileStatus(field(u, "status"), field(u, "profileStatus"))}
	for _, k := range strings.Fields("name city initials gender partitionKey deletedAtIso headline about") {
		result[k] = field(u, k)
	}
	result["previousProfileStatus"] = field(u, "previousProfileStatus")
	if u["interfaceMode"] == "advanced" {
		result["interfaceMode"] = "advanced"
	}
	if v, ok := u["locationCoordinates"].(bson.M); ok {
		result["locationCoordinates"] = bson.M{"latitude": v["latitude"], "longitude": v["longitude"]}
	}
	pref, _ := u["notificationPreferences"].(bson.M)
	result["notificationPreferences"] = bson.M{"muted": pref["muted"] == true}
	counters := MenuCounters(u)
	result["activities"] = counters
	result["counterOverrides"] = counters
	return result
}

func RealtimeSnapshot(u bson.M) bson.M {
	var point bson.M
	if v, ok := u["locationCoordinates"].(bson.M); ok {
		point = bson.M{"latitude": v["latitude"], "longitude": v["longitude"]}
	}
	devices, _ := u["devices"].(bson.A)
	selected := make(bson.A, 0, len(devices))
	for _, item := range devices {
		if d, ok := item.(bson.M); ok {
			selected = append(selected, bson.M{"deviceId": d["deviceId"], "notificationsEnabled": d["notificationsEnabled"] == true})
		}
	}
	return bson.M{"userId": field(u, "userId"), "profileStatus": ProfileStatus(field(u, "status"), field(u, "profileStatus")), "locationCoordinates": point, "notificationDevices": selected, "serverTsIso": util.ISO(time.Now())}
}
