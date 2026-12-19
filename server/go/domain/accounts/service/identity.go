package service

import (
	"strings"
	"time"

	"go.mongodb.org/mongo-driver/v2/bson"

	"github.com/fssrepository/myscoutee-base/server/go/common/util"
)

func accountInitials(text string) string {
	local, _, _ := strings.Cut(text, "@")
	words := strings.FieldsFunc(local, func(r rune) bool { return !(r >= 'a' && r <= 'z' || r >= 'A' && r <= 'Z' || r >= '0' && r <= '9') })
	switch len(words) {
	case 0:
		return "U"
	case 1:
		return strings.ToUpper(words[0][:min(2, len(words[0]))])
	default:
		return strings.ToUpper(words[0][:1] + words[1][:1])
	}
}

func newAccount(id, email, name string, operator bool) bson.M {
	zeros := func(names string) bson.M {
		out := bson.M{}
		for _, k := range strings.Fields(names) {
			out[k] = 0
		}
		return out
	}
	activity := zeros("game chats invitations events hosting cars accommodation supplies tickets contacts feedback adminJobs adminMetrics notifications")
	chat := zeros("all event subEvent group service appSupport groupSupport contacts campaign cases")
	chat["supportCases"] = zeros("pending warned picked solved blocked all")
	activity["chat"] = chat
	activity["event"] = zeros("all active pending invitations hosting drafts trash watchlist")
	activity["asset"] = zeros("cars accommodation supplies tickets carsPending accommodationPending suppliesPending")
	activity["feedbackCounts"] = zeros("ownEvents pending feedbacked removed")
	user := bson.M{"_id": bson.NewObjectID(), "syncKey": util.UUID(), "userId": id, "email": email, "name": name, "initials": accountInitials(util.FirstNonBlank(name, email)), "gender": "", "status": "A", "completion": 0, "profileFormVersion": 0, "activities": activity, "operator": operator}
	if operator {
		user["name"] = util.FirstNonBlank(name, "Operator")
		user["profileStatus"] = "public"
		user["statusText"] = "Operator workspace"
		user["hostTier"] = "Operator"
	} else {
		user["profileStatus"] = "onboarding"
		user["deletedAtIso"] = util.ISO(time.Now())
	}
	return user
}
