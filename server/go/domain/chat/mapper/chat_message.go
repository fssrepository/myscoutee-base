package mapper

import (
	"encoding/json"
	"slices"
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

func pollOptions(attachment document.ChatMessageAttachmentRecord, visit func(map[string]any, []any) bool) string {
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
		if row != nil && visit(row, votes) {
			changed = true
		}
	}
	if changed {
		if data, err := json.Marshal(poll); err == nil {
			return string(data)
		}
	}
	return raw
}

func pollVotes(a document.ChatMessageAttachmentRecord, visit func(string, map[string]any) bool) string {
	return pollOptions(a, func(_ map[string]any, votes []any) bool {
		changed := false
		for _, vote := range votes {
			item, _ := vote.(map[string]any)
			if id := Text(item, "userId"); id != "" && visit(id, item) {
				changed = true
			}
		}
		return changed
	})
}

// The editor receives only visible voters. Replace the actor's vote in
// the stored poll so a filtered or stale client cannot erase other votes.
func ApplyPollVote(stored, submitted document.ChatMessageAttachmentRecord, actor string) document.ChatMessageAttachmentRecord {
	var choice string
	var selected map[string]any
	pollOptions(submitted, func(option map[string]any, votes []any) bool {
		for _, vote := range votes {
			item, _ := vote.(map[string]any)
			if Text(item, "userId") == actor {
				choice, selected = Text(option, "id"), item
			}
		}
		return false
	})
	stored.Description = pollOptions(stored, func(option map[string]any, votes []any) bool {
		others := slices.DeleteFunc(votes, func(v any) bool {
			item, _ := v.(map[string]any)
			return Text(item, "userId") == actor
		})
		if choice != "" && Text(option, "id") == choice {
			option["votes"] = append(others, selected)
			return true
		}
		if len(others) == len(votes) {
			return false
		}
		option["votes"] = others
		return true
	})
	return stored
}

func ProfileIDs(messages []document.ChatMessage) []string {
	ids := []string{}
	for _, m := range messages {
		if m.SubjectUserID != "" {
			ids = append(ids, m.SubjectUserID)
		}
		if m.ReplyTo != nil && m.ReplyTo.SubjectUserID != "" {
			ids = append(ids, m.ReplyTo.SubjectUserID)
		}
		if m.SenderAvatar != nil {
			ids = append(ids, m.SenderAvatar.ID)
		}
		if m.PinnedByUserID != "" {
			ids = append(ids, m.PinnedByUserID)
		}
		if m.DeletedByUserID != "" {
			ids = append(ids, m.DeletedByUserID)
		}
		if m.ReplyTo != nil && m.ReplyTo.SenderID != "" {
			ids = append(ids, m.ReplyTo.SenderID)
		}
		for _, r := range m.ReadBy {
			ids = append(ids, r.ID)
		}
		for _, r := range m.Reactions {
			ids = append(ids, r.UserID)
		}
		for _, a := range m.Attachments {
			if a.OwnerUserID != "" {
				ids = append(ids, a.OwnerUserID)
			}
			pollVotes(a, func(id string, _ map[string]any) bool { ids = append(ids, id); return false })
		}
	}
	return ids
}

func attachment(a document.ChatMessageAttachmentRecord, profiles map[string]bson.M, hidden func(string) bool) bson.M {
	desc := pollOptions(a, func(option map[string]any, votes []any) bool {
		visible := slices.DeleteFunc(votes, func(v any) bool {
			item, _ := v.(map[string]any)
			return hidden(Text(item, "userId"))
		})
		changed := len(visible) != len(votes)
		if changed {
			option["votes"] = visible
		}
		for _, v := range visible {
			item, _ := v.(map[string]any)
			id := Text(item, "userId")
			if !missing(profiles[id], id) {
				continue
			}
			item["name"], item["initials"], item["gender"], item["imageUrl"] = "Deleted user", "DU", "deleted", ""
			changed = true
		}
		return changed
	})
	trim := strings.TrimSpace
	status := "available"
	if trim(a.Status) == "unavailable" {
		status = "unavailable"
	}
	return bson.M{"id": trim(a.ID), "type": trim(a.Type), "title": trim(a.Title), "entityId": trim(a.EntityID), "assetType": trim(a.AssetType), "ownerUserId": trim(a.OwnerUserID),
		"status": status, "unavailableReason": trim(a.UnavailableReason), "subtitle": trim(a.Subtitle), "description": desc, "url": trim(a.URL), "previewUrl": trim(a.PreviewURL), "mimeType": trim(a.MimeType), "sizeBytes": a.SizeBytes}
}

// A membership notice stores the action separately from the person it describes.
// Resolve the name with the same profiles as messages and quoted replies.
func NoticeText(action, subject string, viewer bson.M, profiles map[string]bson.M, members []string) string {
	if subject == "" {
		return action
	}
	user := profiles[subject]
	name := Text(user, "name")
	if name == "" || missing(user, subject) ||
		(accounts.PersonalBlockBetween(viewer, user) &&
			!(slices.Contains(members, subject) && slices.Contains(members, Text(viewer, "userId")))) {
		name = "A member"
	}
	return name + " " + action
}

func Message(m *document.ChatMessage, viewer string, profiles map[string]bson.M, systemText map[string]string, activeMembers ...string) bson.M {
	trim := strings.TrimSpace
	avatar := m.SenderAvatar
	if avatar == nil {
		avatar = &document.ChatAvatarRecord{Initials: "CH"}
	}
	hidden := func(id string) bool {
		return id != "" && id != viewer && accounts.PersonalBlockBetween(profiles[viewer], profiles[id])
	}
	shared := func(id string) bool {
		return slices.Contains(activeMembers, viewer) && slices.Contains(activeMembers, id)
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
	if hidden(id) {
		out["clientId"], out["senderId"] = "", ""
		if !shared(id) {
			out["senderHidden"] = true
			out["senderName"], out["senderInitials"], out["senderGender"], out["senderImageUrl"] = "", "", "", ""
		}
	}
	if hidden(m.DeletedByUserID) {
		out["deletedByUserId"], out["deletedByName"] = "", ""
	}
	if trim(m.DeletedAtISO) != "" {
		return out
	}
	out["text"] = NoticeText(trim(m.Text), m.SubjectUserID, profiles[viewer], profiles, activeMembers)
	if text, ok := systemText[trim(m.ID)]; ok {
		out["text"] = text
	}
	out["editedAtIso"] = trim(m.EditedAtISO)
	out["pinnedAtIso"] = trim(m.PinnedAtISO)
	if !hidden(m.PinnedByUserID) {
		out["pinnedByUserId"] = trim(m.PinnedByUserID)
	}
	if r := m.ReplyTo; r != nil && trim(r.ID) != "" {
		sender := trim(r.Sender)
		if hidden(r.SenderID) && !shared(r.SenderID) {
			sender = ""
		}
		out["replyTo"] = bson.M{"id": trim(r.ID), "sender": sender, "text": NoticeText(trim(r.Text), r.SubjectUserID, profiles[viewer], profiles, activeMembers)}
	}
	readers := bson.A{}
	for _, r := range m.ReadBy {
		if hidden(r.ID) {
			continue
		}
		readers = append(readers, Avatar(r.ID, r.Initials, r.Gender, profiles[trim(r.ID)]))
	}
	out["readBy"] = readers
	reactions := bson.A{}
	for _, r := range m.Reactions {
		id := trim(r.UserID)
		if hidden(id) {
			continue
		}
		name, initials, gender := trim(r.UserName), trim(r.UserInitials), Gender(r.UserGender)
		if missing(profiles[id], id) {
			name, initials, gender = "Deleted user", "DU", "deleted"
		}
		reactions = append(reactions, bson.M{"emoji": trim(r.Emoji), "userId": id, "userName": name, "userInitials": initials, "userGender": gender, "reactedAtIso": trim(r.ReactedAtISO)})
	}
	out["reactions"] = reactions
	attachments := bson.A{}
	if !hidden(id) {
		for _, a := range m.Attachments {
			if !hidden(a.OwnerUserID) {
				attachments = append(attachments, attachment(a, profiles, hidden))
			}
		}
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
