package service

import (
	"cmp"
	"context"
	"maps"
	"slices"
	"strings"
	"time"

	"go.mongodb.org/mongo-driver/v2/bson"
	"go.mongodb.org/mongo-driver/v2/mongo"
	"go.mongodb.org/mongo-driver/v2/mongo/options"

	"github.com/fssrepository/myscoutee-base/server/go/common/util"
	"github.com/fssrepository/myscoutee-base/server/go/domain/access/security"
	adminapi "github.com/fssrepository/myscoutee-base/server/go/domain/administration/api"
	telemetry "github.com/fssrepository/myscoutee-base/server/go/domain/administration/service"
	"github.com/fssrepository/myscoutee-base/server/go/domain/chat/api"
	"github.com/fssrepository/myscoutee-base/server/go/domain/chat/document"
	"github.com/fssrepository/myscoutee-base/server/go/domain/chat/dto"
	"github.com/fssrepository/myscoutee-base/server/go/domain/chat/mapper"
	"github.com/fssrepository/myscoutee-base/server/go/domain/chat/repository"
)

var messagePolicies = map[string]string{
	"send": "chat.message.create", "edit": "chat.message.edit", "delete": "chat.message.delete",
	"pin": "chat.message.pin", "reaction": "chat.reaction.manage", "attachments": "chat.attachment.add",
}

func (c Chats) WriteMessage(ctx context.Context, id, key, action, subject, client string, req dto.MessageRequest) (bson.M, int) {
	policy, ok := messagePolicies[action]
	if !ok {
		return nil, 404
	}
	req.Normalize()
	key, client = strings.TrimSpace(key), strings.TrimSpace(client)
	if (action != "send" && key == "") || (req.Text == "" && (action == "edit" || (action == "send" && len(req.Attachments) == 0))) {
		return nil, 400
	}
	snap, status := c.Require(ctx, id)
	if status == 404 {
		return nil, 403
	}
	if status != 200 {
		return nil, status
	}
	u := snap.Actor
	actor := mapper.Text(u, "userId")
	id = snap.Viewer.ChatID
	subject = strings.TrimSpace(subject)
	if subject == "" || subject == mapper.Text(c.Profile, "userId") {
		subject = actor
	}
	allowed, err := security.Allows(ctx, c.DB, policy, actor, subject, id, map[string]bool{"actorCanAccessChat": true})
	if err != nil {
		return nil, 503
	}
	if !allowed {
		return nil, 403
	}
	if action == "send" || action == "attachments" {
		ids := mapper.ProfileIDs([]document.ChatMessage{{Attachments: req.Attachments}})
		if len(ids) > 0 {
			profiles, err := c.Profiles(ctx, ids)
			if err != nil {
				return nil, 503
			}
			for i := range req.Attachments {
				mapper.CanonicalizePoll(&req.Attachments[i], profiles)
			}
		}
	}
	name := cmp.Or(mapper.Text(u, "name"), actor)
	initials := cmp.Or(mapper.Text(u, "initials"), mapper.MessageInitials(name))
	gender := mapper.Gender(mapper.Text(u, "gender"))
	sent := time.Now()
	now := util.ISO(sent)
	rows := c.DB.Collection(document.ChatMessageCollection)
	var message *document.ChatMessage
	if action == "send" {
		members := util.DistinctIDs(snap.Viewer.MemberIDs)
		if snap.Viewer.ChannelType == "contact" && len(members) == 2 {
			for _, peer := range members {
				if actor == peer {
					continue
				}
				ok, err := (Permissions{DB: c.DB}).Approved(ctx, actor, peer)
				if err != nil {
					return nil, 503
				}
				if !ok {
					return nil, 403
				}
			}
		}
		if err := c.EnsureOwners(ctx, &snap, actor); err != nil {
			return nil, 503
		}
		if client == "" {
			key = util.UUID()
		} else {
			key = util.NameUUID(actor + "\n" + client)
		}
		mine := false
		message = &document.ChatMessage{
			MongoID: document.MessageID(id, key), ChatID: id, ID: key, ClientID: client, Sender: name,
			SenderAvatar: &document.ChatAvatarRecord{ID: actor, Initials: initials, Gender: gender},
			Text:         req.Text, Time: sent.Format("3:04 PM"), SentAtISO: now, Mine: &mine, ReplyTo: req.ReplyTo,
			Reactions: []document.ChatMessageReactionRecord{}, ReadBy: []document.ChatReadAvatarRecord{}, Attachments: req.Attachments,
		}
		return c.InsertMessage(ctx, snap.Records, message, actor, client != "", "chat.message.sent", actor)
	} else {
		message, err = repository.Message(ctx, c.DB, id, key)
		if err != nil {
			return nil, 503
		}
		if message == nil {
			return nil, 404
		}
		if (action == "edit" || action == "delete") && (message.SenderAvatar == nil || strings.TrimSpace(message.SenderAvatar.ID) != actor) {
			return nil, 403
		}
		if strings.TrimSpace(message.DeletedAtISO) != "" && (action == "edit" || action == "attachments") {
			return nil, 400
		}
		switch action {
		case "edit":
			message.Text = req.Text
			message.EditedAtISO = now
		case "delete":
			message.Text = ""
			message.DeletedAtISO = now
			message.DeletedByUserID = actor
			message.DeletedByName = name
			message.ReadBy = []document.ChatReadAvatarRecord{}
			message.Reactions = []document.ChatMessageReactionRecord{}
			message.Attachments = []document.ChatMessageAttachmentRecord{}
			message.ReplyTo = nil
			message.EditedAtISO = ""
			message.PinnedAtISO = ""
			message.PinnedByUserID = ""
		case "pin":
			message.PinnedAtISO = ""
			message.PinnedByUserID = ""
			if req.Pinned {
				message.PinnedAtISO = now
				message.PinnedByUserID = actor
			}
		case "reaction":
			message.Reactions = slices.DeleteFunc(message.Reactions, func(r document.ChatMessageReactionRecord) bool { return strings.TrimSpace(r.UserID) == actor })
			if req.Emoji != "" {
				message.Reactions = append(message.Reactions, document.ChatMessageReactionRecord{UserID: actor, UserName: name, UserInitials: initials, UserGender: gender, Emoji: req.Emoji, ReactedAtISO: now})
			}
		case "attachments":
			message.Attachments = req.Attachments
		}
		message.RefreshMessageSearchFields()
		result, err := rows.ReplaceOne(ctx, bson.M{"_id": message.MongoID, "chatId": id}, message)
		if err != nil {
			return nil, 503
		}
		if result.MatchedCount == 0 {
			return nil, 404
		}
		latest, err := repository.MessagePage(ctx, c.DB, id, 0, 1)
		if err != nil {
			return nil, 503
		}
		if len(latest) > 0 {
			// Editing a message only refreshes the preview and revision.
			update := bson.M{"$set": summaryFields(&latest[0]), "$inc": bson.M{"revision": int64(1)}}
			if _, err := c.DB.Collection(api.ChatCollection).UpdateMany(ctx, bson.M{"id": id}, update); err != nil {
				return nil, 503
			}
		}
	}
	return c.MessageDTO(ctx, message, actor, true)
}

// InsertMessage publishes and increments unread counts only for a newly inserted message.
func (c Chats) InsertMessage(ctx context.Context, records []api.Chat, m *document.ChatMessage, actor string, stable bool, event, source string) (bson.M, int) {
	m.MongoID = document.MessageID(m.ChatID, m.ID)
	// Publish only the reference until purge can see this reply.
	reply := m.ReplyTo
	if reply != nil {
		reply.ID = strings.TrimSpace(reply.ID)
		if reply.ID == "" {
			reply = nil
			m.ReplyTo = nil
		} else {
			m.ReplyTo = &document.ChatMessageReplyRecord{ID: reply.ID}
		}
	}
	m.RefreshMessageSearchFields()
	if _, err := c.DB.Collection(document.ChatMessageCollection).InsertOne(ctx, m); err != nil {
		if !stable || !mongo.IsDuplicateKeyError(err) {
			return nil, 503
		}
		previous, err := repository.Message(ctx, c.DB, m.ChatID, m.ID)
		if err != nil || previous == nil {
			return nil, 503
		}
		return c.MessageDTO(ctx, previous, actor, false)
	}
	if reply != nil {
		rows := c.DB.Collection(document.ChatMessageCollection)
		q := bson.M{"chatId": m.ChatID, "id": reply.ID, "senderAvatar.gender": "deleted", "deletedAtIso": bson.M{"$gt": ""}}
		err := rows.FindOne(ctx, q, options.FindOne().SetProjection(bson.M{"_id": 1})).Err()
		if err == nil {
			reply.Sender = deletedSender
			reply.Text = unavailableQuote
		} else if err != mongo.ErrNoDocuments {
			return nil, 503
		}
		result, err := rows.UpdateOne(ctx, bson.M{"_id": m.MongoID, "replyTo.id": reply.ID, "replyTo.sender": "", "replyTo.text": ""}, bson.M{"$set": bson.M{"replyTo.sender": reply.Sender, "replyTo.text": reply.Text}})
		if err != nil {
			return nil, 503
		}
		if result.MatchedCount == 0 {
			reply.Sender = deletedSender
			reply.Text = unavailableQuote
		}
		m.ReplyTo = reply
	}
	if err := c.applyNewMessage(ctx, records, m, actor); err != nil {
		return nil, 503
	}
	if event != "" {
		telemetry.Record(ctx, c.Redis, c.Demo, nil, adminapi.AdminTelemetryEvent{EventKey: event, Domain: "chats", EntityID: m.ChatID, ActorUserID: source})
	}
	result, status := c.MessageDTO(ctx, m, actor, true)
	if status == 200 && c.notifyRecipients(ctx, records, m.ChatID, result) != nil {
		return nil, 503
	}
	return result, status
}

func (c Chats) MessageDTO(ctx context.Context, m *document.ChatMessage, actor string, publish bool) (bson.M, int) {
	profiles, err := c.Profiles(ctx, mapper.ProfileIDs([]document.ChatMessage{*m}))
	if err != nil {
		return nil, 503
	}
	dto := mapper.Message(m, actor, profiles, c.SystemText)
	if publish {
		event := maps.Clone(dto)
		delete(event, "mine")
		event["type"], event["chatId"] = "message", m.ChatID
		c.publish(ctx, event)
	}
	return dto, 200
}

func (c Chats) EnsureOwners(ctx context.Context, snap *Snapshot, actor string) error {
	owned := map[string]bool{}
	members := []string{actor}
	for _, chat := range snap.Records {
		owned[chat.OwnerUserID] = true
		members = append(members, chat.MemberIDs...)
	}
	for _, member := range util.DistinctIDs(members) {
		if owned[member] {
			continue
		}
		copy := snap.Records[0]
		copy.MongoID = OwnerKey(member, copy.ChatID)
		copy.OwnerUserID = member
		count, err := c.DB.Collection(document.ChatMessageCollection).CountDocuments(ctx, bson.M{"chatId": copy.ChatID, "senderAvatar.id": bson.M{"$ne": member}, "readBy.id": bson.M{"$ne": member}})
		if err != nil {
			return err
		}
		n := int32(min(count, 2147483647))
		copy.Unread = &n
		_, err = c.DB.Collection(api.ChatCollection).UpdateOne(ctx, bson.M{"_id": copy.MongoID}, bson.M{"$setOnInsert": copy}, options.UpdateOne().SetUpsert(true))
		if err != nil {
			return err
		}
		snap.Records = append(snap.Records, copy)
	}
	return nil
}

func summaryFields(m *document.ChatMessage) bson.M {
	author := ""
	if m.SenderAvatar != nil {
		author = strings.TrimSpace(m.SenderAvatar.ID)
	}
	return bson.M{"lastMessage": mapper.Summary(m), "lastSenderId": author, "dateIso": m.SentAtISO}
}

// System messages have no sender copy. Every participant receives an unread message.
func (c Chats) applyNewMessage(ctx context.Context, records []api.Chat, m *document.ChatMessage, sender string) error {
	fields := summaryFields(m)
	collection := c.DB.Collection(api.ChatCollection)
	writes := make([]mongo.WriteModel, 0, len(records))
	counters := make([]mongo.WriteModel, 0, len(records))
	for i := range records {
		chat := &records[i]
		if chat.MongoID == "" {
			continue
		}
		previous := mapper.Unread(chat)
		current := previous + 1
		if sender != "" && chat.OwnerUserID == sender {
			current = 0
		}
		if delta := current - previous; delta != 0 && chat.OwnerUserID != "" {
			counters = append(counters, mongo.NewUpdateOneModel().
				SetFilter(bson.M{"userId": chat.OwnerUserID}).
				SetUpdate(c.counterUpdate(chat, delta)))
		}
		next := maps.Clone(fields)
		next["unread"] = current
		writes = append(writes, mongo.NewUpdateOneModel().SetFilter(bson.M{"_id": chat.MongoID}).SetUpdate(bson.M{"$set": next, "$inc": bson.M{"revision": int64(1)}}))
	}
	if len(writes) == 0 {
		return nil
	}
	if _, err := collection.BulkWrite(ctx, writes, options.BulkWrite().SetOrdered(false)); err != nil {
		return err
	}
	if len(counters) > 0 {
		_, err := c.DB.Collection("users").BulkWrite(ctx, counters, options.BulkWrite().SetOrdered(false))
		return err
	}
	return nil
}
