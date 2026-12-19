package mapper

import (
	"encoding/json"
	"fmt"
	"strings"

	"go.mongodb.org/mongo-driver/v2/bson"

	accounts "github.com/fssrepository/myscoutee-base/server/go/domain/accounts/service"
	"github.com/fssrepository/myscoutee-base/server/go/domain/chat/document"
)

func MessageInitials(s string) string {
	parts := strings.Fields(s)
	if len(parts) == 0 {
		return "CH"
	}
	if len(parts) == 1 {
		v := []rune(parts[0])
		return strings.ToUpper(string(v[:min(2, len(v))]))
	}
	return strings.ToUpper(string([]rune{[]rune(parts[0])[0], []rune(parts[len(parts)-1])[0]}))
}

func Gender(value string) string {
	normalized := strings.ToLower(strings.TrimSpace(value))
	if normalized == "deleted" || normalized == "system" {
		return normalized
	}
	if strings.HasPrefix(normalized, "w") || strings.HasPrefix(normalized, "f") {
		return "woman"
	}
	return "man"
}

func missing(u bson.M, id string) bool {
	return id != "" && (u == nil || strings.EqualFold(Text(u, "status"), "D") || strings.EqualFold(Text(u, "profileStatus"), "deleted"))
}

func Avatar(id, initials, gender string, u bson.M) bson.M {
	id = strings.TrimSpace(id)
	initials = strings.TrimSpace(initials)
	gender = Gender(gender)
	if missing(u, id) {
		initials, gender = "DU", "deleted"
	}
	image := ""
	if images := accounts.ProfileStrings(u["images"]); gender != "deleted" && len(images) > 0 {
		image = images[0]
	}
	return bson.M{"id": id, "initials": initials, "gender": gender, "imageUrl": image}
}

func pollVotes(attachment document.ChatMessageAttachmentRecord, visit func(string, map[string]any) bool) string {
	raw := strings.TrimSpace(attachment.Description)
	if !strings.EqualFold(strings.TrimSpace(attachment.Type), "poll") {
		return raw
	}
	var poll map[string]any
	if json.Unmarshal([]byte(raw), &poll) != nil {
		return raw
	}
	opts, _ := poll["options"].([]any)
	changed := false
	for _, opt := range opts {
		row, _ := opt.(map[string]any)
		votes, _ := row["votes"].([]any)
		for _, vote := range votes {
			item, _ := vote.(map[string]any)
			if item["userId"] == nil {
				continue
			}
			if id := strings.TrimSpace(fmt.Sprint(item["userId"])); id != "" && visit(id, item) {
				changed = true
			}
		}
	}
	if changed {
		if data, err := json.Marshal(poll); err == nil {
			return string(data)
		}
	}
	return raw
}

func ProfileIDs(messages []document.ChatMessage) []string {
	ids := []string{}
	for _, m := range messages {
		if m.SenderAvatar != nil {
			ids = append(ids, m.SenderAvatar.ID)
		}
		for _, r := range m.ReadBy {
			ids = append(ids, r.ID)
		}
		for _, r := range m.Reactions {
			ids = append(ids, r.UserID)
		}
		for _, a := range m.Attachments {
			pollVotes(a, func(id string, _ map[string]any) bool { ids = append(ids, id); return false })
		}
	}
	return ids
}

func attachment(a document.ChatMessageAttachmentRecord, profiles map[string]bson.M) bson.M {
	desc := pollVotes(a, func(id string, item map[string]any) bool {
		if !missing(profiles[id], id) {
			return false
		}
		if item["name"] == "Deleted user" && item["initials"] == "DU" && item["gender"] == "deleted" && item["imageUrl"] == "" {
			return false
		}
		item["name"] = "Deleted user"
		item["initials"] = "DU"
		item["gender"] = "deleted"
		item["imageUrl"] = ""
		return true
	})
	trim := strings.TrimSpace
	status := "available"
	if trim(a.Status) == "unavailable" {
		status = "unavailable"
	}
	return bson.M{"id": trim(a.ID), "type": trim(a.Type), "title": trim(a.Title), "entityId": trim(a.EntityID), "assetType": trim(a.AssetType), "ownerUserId": trim(a.OwnerUserID),
		"status": status, "unavailableReason": trim(a.UnavailableReason), "subtitle": trim(a.Subtitle), "description": desc, "url": trim(a.URL), "previewUrl": trim(a.PreviewURL), "mimeType": trim(a.MimeType), "sizeBytes": a.SizeBytes}
}

func Message(m *document.ChatMessage, viewer string, profiles map[string]bson.M, systemText map[string]string) bson.M {
	trim := strings.TrimSpace
	avatar := m.SenderAvatar
	if avatar == nil {
		avatar = &document.ChatAvatarRecord{Initials: "CH"}
	}
	id := trim(avatar.ID)
	a := Avatar(id, avatar.Initials, avatar.Gender, profiles[id])
	name := trim(m.Sender)
	if missing(profiles[id], id) {
		name = "Deleted user"
	}
	out := bson.M{"id": trim(m.ID), "clientId": trim(m.ClientID), "senderId": id, "senderName": name, "senderInitials": a["initials"], "senderGender": a["gender"], "senderImageUrl": a["imageUrl"],
		"text": "", "sentAtIso": trim(m.SentAtISO), "mine": id == trim(viewer), "readBy": bson.A{}, "deletedAtIso": trim(m.DeletedAtISO), "deletedByUserId": trim(m.DeletedByUserID), "deletedByName": trim(m.DeletedByName),
		"editedAtIso": "", "pinnedAtIso": "", "pinnedByUserId": "", "replyTo": nil, "reactions": bson.A{}, "attachments": bson.A{}}
	if trim(m.DeletedAtISO) != "" {
		return out
	}
	out["text"] = trim(m.Text)
	if text, ok := systemText[trim(m.ID)]; ok {
		out["text"] = text
	}
	out["editedAtIso"] = trim(m.EditedAtISO)
	out["pinnedAtIso"] = trim(m.PinnedAtISO)
	out["pinnedByUserId"] = trim(m.PinnedByUserID)
	if r := m.ReplyTo; r != nil && trim(r.ID) != "" {
		out["replyTo"] = bson.M{"id": trim(r.ID), "sender": trim(r.Sender), "text": trim(r.Text)}
	}
	readers := bson.A{}
	for _, r := range m.ReadBy {
		readers = append(readers, Avatar(r.ID, r.Initials, r.Gender, profiles[trim(r.ID)]))
	}
	out["readBy"] = readers
	reactions := bson.A{}
	for _, r := range m.Reactions {
		id := trim(r.UserID)
		name, initials, gender := trim(r.UserName), trim(r.UserInitials), Gender(r.UserGender)
		if missing(profiles[id], id) {
			name, initials, gender = "Deleted user", "DU", "deleted"
		}
		reactions = append(reactions, bson.M{"emoji": trim(r.Emoji), "userId": id, "userName": name, "userInitials": initials, "userGender": gender, "reactedAtIso": trim(r.ReactedAtISO)})
	}
	out["reactions"] = reactions
	attachments := bson.A{}
	for _, a := range m.Attachments {
		attachments = append(attachments, attachment(a, profiles))
	}
	out["attachments"] = attachments
	return out
}

func Summary(m *document.ChatMessage) string {
	if strings.TrimSpace(m.DeletedAtISO) != "" {
		return "Deleted a message"
	}
	if text := strings.TrimSpace(m.Text); text != "" {
		return text
	}
	if len(m.Attachments) == 0 {
		return ""
	}
	a := m.Attachments[0]
	switch strings.ToLower(strings.TrimSpace(a.Type)) {
	case "image":
		return "Sent an image"
	case "event":
		return "Shared an event"
	case "asset":
		return "Shared an asset"
	case "voice":
		return "Sent a voice clip"
	case "poll":
		return "Created a poll"
	case "link":
		return "Shared a link"
	}
	if title := strings.TrimSpace(a.Title); title != "" {
		return title
	}
	return "Shared an attachment"
}

func CanonicalizePoll(a *document.ChatMessageAttachmentRecord, profiles map[string]bson.M) {
	a.Description = pollVotes(*a, func(id string, vote map[string]any) bool {
		u := profiles[id]
		name := Text(u, "name")
		if name == "" {
			name = id
		}
		initials := Text(u, "initials")
		if initials == "" {
			initials = MessageInitials(name)
		}
		avatar := Avatar(id, initials, Text(u, "gender"), u)
		if missing(u, id) {
			name = "Deleted user"
		}
		vote["name"], vote["initials"], vote["gender"], vote["imageUrl"] = name, avatar["initials"], avatar["gender"], avatar["imageUrl"]
		return true
	})
}
