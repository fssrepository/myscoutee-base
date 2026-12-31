package service

import (
	"context"
	"encoding/json"
	"slices"
	"strings"
	"time"

	"go.mongodb.org/mongo-driver/v2/bson"
	"go.mongodb.org/mongo-driver/v2/mongo"

	store "github.com/fssrepository/myscoutee-base/server/go/common/mongo"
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
	if err := store.DeleteByAnyField(ctx, db, repository.ContactOperations, user, "actor", "target"); err != nil {
		return err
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
		latest, err := repository.MessagePage(ctx, db, id, 0, 1, "")
		if err != nil {
			return err
		}
		fields := bson.M{"lastMessageId": "", "lastMessage": "", "lastSenderId": "", "lastSubjectUserId": nil}
		if len(latest) > 0 {
			fields["lastMessageId"], fields["lastMessage"] = latest[0].ID, mapper.Summary(&latest[0])
			fields["lastSubjectUserId"] = mapper.Nullable(latest[0].SubjectUserID)
			if from := latest[0].SenderAvatar; from != nil {
				fields["lastSenderId"] = strings.TrimSpace(from.ID)
			}
		}
		if _, err = chats.UpdateMany(ctx, bson.M{"id": id, "archivedAtIso": nil}, bson.M{"$set": fields}); err != nil {
			return err
		}
		archived := bson.M{"id": id, "archivedAtIso": bson.M{"$ne": nil}, "$or": bson.A{bson.M{"lastSenderId": user}, bson.M{"lastSubjectUserId": user}}}
		if _, err = chats.UpdateMany(ctx, archived, hiddenPreview()); err != nil {
			return err
		}
	}
	return nil
}

const deletedSender = "Deleted user"
const unavailableQuote = "Message unavailable"

func purgeMessages(ctx context.Context, db *mongo.Database, storage media.Storage, id, user, now string) error {
	rows := db.Collection(document.ChatMessageCollection)
	var sent []string
	var after string
	const size = 100
	for {
		page, err := repository.PrivacyBatch(ctx, db, id, after)
		if err != nil {
			return err
		}
		batch := []mongo.WriteModel{}
		for i := range page {
			m := &page[i]
			if m.SenderAvatar != nil && strings.TrimSpace(m.SenderAvatar.ID) == user {
				sent = append(sent, m.ID)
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
			if scrubMessage(m, user, now) {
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
			break
		}
		after = page[len(page)-1].ID
	}
	for part := range slices.Chunk(sent, 4096) {
		if err := hideQuotes(ctx, rows, id, part); err != nil {
			return err
		}
	}
	return nil
}

func hiddenPreview() bson.M {
	return bson.M{"$set": bson.M{"lastMessage": unavailableQuote, "lastSenderId": ""}, "$unset": bson.M{"lastSubjectUserId": ""}}
}

func hideQuotes(ctx context.Context, rows *mongo.Collection, chatID string, ids []string) error {
	_, err := rows.UpdateMany(ctx, bson.M{"chatId": chatID, "replyTo.id": bson.M{"$in": ids}}, bson.M{
		"$set":   bson.M{"replyTo.sender": deletedSender, "replyTo.text": unavailableQuote},
		"$unset": bson.M{"replyTo.senderId": "", "replyTo.subjectUserId": ""},
	})
	return err
}

func scrubMessage(m *document.ChatMessage, user, now string) bool {
	changed := false
	if avatar := m.SenderAvatar; avatar != nil && strings.TrimSpace(avatar.ID) == user {
		m.Sender = deletedSender
		avatar.Initials = "DU"
		avatar.Gender = "deleted"
		m.Text = ""
		m.PreviousText = nil
		m.Attachments = []document.ChatMessageAttachmentRecord{}
		m.ReadBy = []document.ChatReadAvatarRecord{}
		m.Reactions = []document.ChatMessageReactionRecord{}
		m.EditedAtISO, m.PinnedAtISO, m.PinnedByUserID = "", "", ""
		if strings.TrimSpace(m.DeletedAtISO) == "" {
			m.DeletedAtISO, m.DeletedByUserID = now, user
		}
		m.DeletedByName = deletedSender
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
	if strings.TrimSpace(m.PinnedByUserID) == user {
		m.PinnedAtISO, m.PinnedByUserID = "", ""
		changed = true
	}
	if strings.TrimSpace(m.DeletedByUserID) == user {
		m.DeletedByName = deletedSender
		changed = true
	}
	return changed || readers != len(m.ReadBy) || reactions != len(m.Reactions)
}

func removeVotes(a *document.ChatMessageAttachmentRecord, user string) bool {
	var poll map[string]any
	if !strings.Contains(a.Description, user) || json.Unmarshal([]byte(a.Description), &poll) != nil {
		return false
	}
	return removePollVotes(a, poll, user)
}

func removePollVotes(a *document.ChatMessageAttachmentRecord, poll map[string]any, user string) bool {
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
