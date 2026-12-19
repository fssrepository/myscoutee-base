package service

import (
	"context"
	"encoding/json"
	"slices"
	"strings"
	"time"

	"go.mongodb.org/mongo-driver/v2/bson"
	"go.mongodb.org/mongo-driver/v2/mongo"

	"github.com/fssrepository/myscoutee-base/server/go/common/util"
	"github.com/fssrepository/myscoutee-base/server/go/domain/chat/api"
	"github.com/fssrepository/myscoutee-base/server/go/domain/chat/document"
	"github.com/fssrepository/myscoutee-base/server/go/domain/chat/mapper"
	"github.com/fssrepository/myscoutee-base/server/go/domain/chat/repository"
	media "github.com/fssrepository/myscoutee-base/server/go/domain/media/service"
)

func PurgeUserChatActivity(ctx context.Context, db *mongo.Database, storage media.Storage, user string) error {
	user = strings.TrimSpace(user)
	if user == "" {
		return nil
	}
	chats := db.Collection(api.ChatCollection)
	messages := db.Collection(document.ChatMessageCollection)
	var owned, participated []string
	if err := chats.Distinct(ctx, "id", bson.M{"$or": bson.A{bson.M{"ownerUserId": user}, bson.M{"memberIds": user}}}).Decode(&owned); err != nil {
		return err
	}
	activity := bson.A{}
	for _, field := range []string{"messageSenderUserIds", "messageReadByUserIds", "messageReactionUserIds", "pollVoterUserIds"} {
		activity = append(activity, bson.M{field: user})
	}
	if err := messages.Distinct(ctx, "chatId", bson.M{"$or": activity}).Decode(&participated); err != nil {
		return err
	}
	now := util.ISO(time.Now())
	for _, id := range util.DistinctIDs(append(owned, participated...)) {
		if err := purgeMessages(ctx, db, storage, id, user, now); err != nil {
			return err
		}
		if _, err := chats.UpdateMany(ctx, bson.M{"id": id, "memberIds": user}, bson.M{"$pull": bson.M{"memberIds": user}}); err != nil {
			return err
		}
		if _, err := chats.UpdateMany(ctx, bson.M{"id": id, "ownerUserId": user}, bson.M{"$set": bson.M{"ownerUserId": "deleted-user"}}); err != nil {
			return err
		}
		latest, err := repository.MessagePage(ctx, db, id, 0, 1)
		if err != nil {
			return err
		}
		fields := bson.M{"lastMessage": "", "lastSenderId": ""}
		if len(latest) > 0 {
			fields["lastMessage"] = mapper.Summary(&latest[0])
			if from := latest[0].SenderAvatar; from != nil {
				fields["lastSenderId"] = strings.TrimSpace(from.ID)
			}
		}
		if _, err = chats.UpdateMany(ctx, bson.M{"id": id}, bson.M{"$set": fields}); err != nil {
			return err
		}
	}
	return nil
}

func purgeMessages(ctx context.Context, db *mongo.Database, storage media.Storage, id, user, now string) error {
	rows := db.Collection(document.ChatMessageCollection)
	var sent []string
	if err := rows.Distinct(ctx, "id", bson.M{"chatId": id, "senderAvatar.id": user}).Decode(&sent); err != nil {
		return err
	}
	ids := map[string]bool{}
	for _, key := range util.DistinctIDs(sent) {
		ids[key] = true
	}
	const size = 100
	for offset := int64(0); ; offset += size {
		page, err := repository.MessagePage(ctx, db, id, offset, size)
		if err != nil {
			return err
		}
		batch := []mongo.WriteModel{}
		for i := range page {
			m := &page[i]
			if m.SenderAvatar != nil && strings.TrimSpace(m.SenderAvatar.ID) == user {
				for _, a := range m.Attachments {
					switch strings.ToLower(strings.TrimSpace(a.Type)) {
					case "voice", "image":
						for _, ref := range []string{a.URL, a.PreviewURL} {
							if err := storage.Delete(ctx, ref); err != nil {
								return err
							}
						}
					}
				}
			}
			if scrubMessage(m, user, now, ids) {
				m.RefreshMessageSearchFields()
				batch = append(batch, mongo.NewReplaceOneModel().SetFilter(bson.M{"_id": m.MongoID, "chatId": id}).SetReplacement(m))
			}
		}
		if len(batch) > 0 {
			if _, err = rows.BulkWrite(ctx, batch); err != nil {
				return err
			}
		}
		if len(page) < size {
			return nil
		}
	}
}

func scrubMessage(m *document.ChatMessage, user, now string, sent map[string]bool) bool {
	changed := false
	if avatar := m.SenderAvatar; avatar != nil && strings.TrimSpace(avatar.ID) == user {
		m.Sender = "Deleted user"
		avatar.Initials = "DU"
		avatar.Gender = "deleted"
		m.Text = ""
		m.Attachments = []document.ChatMessageAttachmentRecord{}
		m.ReadBy = []document.ChatReadAvatarRecord{}
		m.Reactions = []document.ChatMessageReactionRecord{}
		m.EditedAtISO, m.PinnedAtISO, m.PinnedByUserID = "", "", ""
		if strings.TrimSpace(m.DeletedAtISO) == "" {
			m.DeletedAtISO, m.DeletedByUserID = now, user
		}
		m.DeletedByName = "Deleted user"
		changed = true
	}
	readers, reactions := len(m.ReadBy), len(m.Reactions)
	m.ReadBy = slices.DeleteFunc(m.ReadBy, func(r document.ChatReadAvatarRecord) bool { return strings.TrimSpace(r.ID) == user })
	m.Reactions = slices.DeleteFunc(m.Reactions, func(r document.ChatMessageReactionRecord) bool { return strings.TrimSpace(r.UserID) == user })
	for i := range m.Attachments {
		a := &m.Attachments[i]
		if strings.EqualFold(strings.TrimSpace(a.Type), "poll") && removeVotes(a, user) {
			changed = true
		}
	}
	if reply := m.ReplyTo; reply != nil && sent[strings.TrimSpace(reply.ID)] {
		reply.Sender = "Deleted user"
		reply.Text = "Message unavailable"
		changed = true
	}
	if strings.TrimSpace(m.PinnedByUserID) == user {
		m.PinnedAtISO, m.PinnedByUserID = "", ""
		changed = true
	}
	if strings.TrimSpace(m.DeletedByUserID) == user {
		m.DeletedByName = "Deleted user"
		changed = true
	}
	return changed || readers != len(m.ReadBy) || reactions != len(m.Reactions)
}

func removeVotes(a *document.ChatMessageAttachmentRecord, user string) bool {
	var poll map[string]any
	if !strings.Contains(a.Description, user) || json.Unmarshal([]byte(a.Description), &poll) != nil {
		return false
	}
	changed := false
	options, _ := poll["options"].([]any)
	for _, raw := range options {
		option, _ := raw.(map[string]any)
		votes, _ := option["votes"].([]any)
		next := slices.DeleteFunc(votes, func(v any) bool {
			row, _ := v.(map[string]any)
			id, _ := row["userId"].(string)
			return strings.TrimSpace(id) == user
		})
		if len(next) != len(votes) {
			option["votes"] = next
			changed = true
		}
	}
	if !changed {
		return false
	}
	body, err := json.Marshal(poll)
	if err != nil {
		return false
	}
	a.Description = string(body)
	return true
}
