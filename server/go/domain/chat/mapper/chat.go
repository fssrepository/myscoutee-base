package mapper

import (
	"cmp"
	"slices"
	"strings"

	"go.mongodb.org/mongo-driver/v2/bson"

	"github.com/fssrepository/myscoutee-base/server/go/common/util"
	accounts "github.com/fssrepository/myscoutee-base/server/go/domain/accounts/service"
	"github.com/fssrepository/myscoutee-base/server/go/domain/chat/api"
)

func Text(u bson.M, k string) string { s, _ := u[k].(string); return strings.TrimSpace(s) }
func Nullable(s string) any {
	if strings.TrimSpace(s) == "" {
		return nil
	}
	return strings.TrimSpace(s)
}

func Member(u bson.M, status string) bson.M {
	id := Text(u, "userId")
	name := cmp.Or(Text(u, "name"), id)
	gender := "man"
	if strings.EqualFold(Text(u, "gender"), "woman") {
		gender = "woman"
	}
	var image any
	if images := accounts.ProfileStrings(u["images"]); len(images) > 0 {
		image = images[0]
	}
	if status != "pending" {
		status = "accepted"
	}
	return bson.M{"id": id, "name": name, "initials": cmp.Or(Text(u, "initials"), util.Initials(name)), "gender": gender, "imageUrl": image, "status": status}
}

func Support(c *api.Chat) bool {
	return strings.EqualFold(strings.TrimSpace(c.ChannelType), "supportCase") || c.SupportCase != nil || strings.HasPrefix(strings.TrimSpace(c.ChatID), "c-support-admin-")
}

func supportCase(c *api.Chat) bson.M {
	if !Support(c) {
		return nil
	}
	result := bson.M{"status": "pending", "assignee": nil, "updatedAtIso": ""}
	if record := c.SupportCase; record != nil {
		switch status := strings.ToLower(strings.TrimSpace(record.Status)); status {
		case "warned", "picked", "solved", "blocked":
			result["status"] = status
		}
		result["updatedAtIso"] = strings.TrimSpace(record.UpdatedAtISO)
		if a := record.Assignee; a != nil && strings.TrimSpace(a.UserID) != "" {
			result["assignee"] = bson.M{"userId": strings.TrimSpace(a.UserID), "name": strings.TrimSpace(a.Name), "initials": strings.TrimSpace(a.Initials)}
		}
	}
	return result
}

func Revision(c *api.Chat) int64 {
	if c.Revision != nil {
		return max(1, *c.Revision)
	}
	return 1
}

func Unread(c *api.Chat) int32 {
	if c.Unread != nil {
		return max(0, *c.Unread)
	}
	return 0
}

func Chat(c *api.Chat, users map[string]bson.M, viewer bson.M, extended bool) bson.M {
	ids := make([]string, 0, len(c.MemberIDs))
	title, avatar := strings.TrimSpace(c.Title), strings.TrimSpace(c.Avatar)
	lastSender := strings.TrimSpace(c.LastSenderID)
	if accounts.PersonalBlockBetween(viewer, users[lastSender]) {
		lastSender = ""
	}
	members := bson.A{}
	for _, id := range c.MemberIDs {
		u := users[strings.TrimSpace(id)]
		if accounts.PersonalBlockBetween(viewer, u) {
			// A contact room's label can contain a participant's name.
			if c.ChannelType == "contact" {
				title, avatar = "", ""
			}
			continue
		}
		ids = append(ids, id)
		if u != nil {
			members = append(members, Member(u, "accepted"))
		}
	}
	out := bson.M{"id": strings.TrimSpace(c.ChatID), "avatar": avatar, "title": title, "lastMessage": NoticeText(strings.TrimSpace(c.LastMessage), c.LastSubjectUserID, viewer, users, c.MemberIDs), "lastSenderId": lastSender,
		"memberIds": ids, "members": members, "unread": Unread(c), "dateIso": Nullable(c.DateISO),
		"contextStartAtIso": Nullable(c.ContextStartAtISO), "contextEndAtIso": Nullable(c.ContextEndAtISO), "channelType": Nullable(c.ChannelType), "ownerId": Nullable(c.OwnerID),
		"distanceKm": c.DistanceKm, "distanceMetersExact": c.DistanceMetersExact, "supportCase": supportCase(c), "ownerStatus": Nullable(c.OwnerStatus), "revision": Revision(c)}
	if c.ContactGroup {
		out["contactGroup"] = true
	}
	if c.OwnerUserID == Text(viewer, "userId") && c.InvitedByUserID != "" && c.InvitedByUserID != c.OwnerUserID && slices.Contains(ids, c.InvitedByUserID) {
		out["invitedByUserId"] = c.InvitedByUserID
	}
	if extended {
		out["eventId"] = strings.TrimSpace(c.EventID)
		out["subEventId"] = strings.TrimSpace(c.SubEventID)
		out["groupId"] = strings.TrimSpace(c.GroupID)
		out["caseOfferId"] = Nullable(c.CaseOfferID)
		out["metrics"] = nil
		out["navigationContext"] = nil
	}
	return out
}

func Header(c *api.Chat, known *int64, menu bson.M) bson.M {
	revision := Revision(c)
	return bson.M{"revision": revision, "changed": known == nil || *known != revision, "ownerStatus": Nullable(c.OwnerStatus), "unread": Unread(c),
		"lastMessage": strings.TrimSpace(c.LastMessage), "lastSenderId": Nullable(c.LastSenderID), "dateIso": Nullable(c.DateISO), "contextStartAtIso": Nullable(c.ContextStartAtISO),
		"contextEndAtIso": Nullable(c.ContextEndAtISO), "chats": menu["chats"], "chatCounters": menu["chat"]}
}
