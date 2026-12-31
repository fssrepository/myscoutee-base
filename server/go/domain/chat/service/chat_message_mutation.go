package service

import (
	"cmp"
	"context"
	"maps"
	"math"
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
	sent := time.Now()
	now := util.ISO(sent)
	rows := c.DB.Collection(document.ChatMessageCollection)
	var message *document.ChatMessage
	if action == "send" {
		members := util.DistinctIDs(snap.Viewer.MemberIDs)
		if snap.Viewer.ChannelType == "contact" && !snap.Viewer.ContactGroup && len(members) == 2 {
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
		message = newChatMessage(id, key, actor, client, u, sent, req)
		return c.InsertMessage(ctx, snap.Records, message, actor, client != "", "chat.message.sent", actor)
	} else {
		name := cmp.Or(mapper.Text(u, "name"), actor)
		initials := cmp.Or(mapper.Text(u, "initials"), mapper.MessageInitials(name))
		gender := mapper.Gender(mapper.Text(u, "gender"))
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
		match := bson.M{"_id": message.MongoID, "chatId": id}
		// Avoid restoring a deleted text or quote from a stale read.
		for field, value := range map[string]string{"editedAtIso": message.EditedAtISO, "deletedAtIso": message.DeletedAtISO} {
			if value == "" {
				match[field] = bson.M{"$in": bson.A{nil, ""}}
			} else {
				match[field] = value
			}
		}
		if message.ReplyTo != nil {
			match["replyTo.text"] = message.ReplyTo.Text
		}
		switch action {
		case "edit":
			if message.Text == req.Text {
				return c.MessageDTO(ctx, message, actor, false, snap.Records...)
			}
			message.PreviousText = append(message.PreviousText, document.ChatMessageText{Text: message.Text, EditedAtISO: message.EditedAtISO})
			message.Text = req.Text
			message.EditedAtISO = now
		case "delete":
			message.Text = ""
			message.PreviousText = nil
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
			voted := false
			for _, submitted := range req.Attachments {
				if submitted.Type != "poll" {
					continue
				}
				for j, stored := range message.Attachments {
					if stored.Type == "poll" && stored.ID == submitted.ID {
						voted = true
						message.Attachments[j] = mapper.ApplyPollVote(stored, submitted, actor)
						break
					}
				}
			}
			if !voted {
				message.Attachments = req.Attachments
			}
		}
		message.RefreshMessageSearchFields()
		result, err := rows.ReplaceOne(ctx, match, message)
		if err != nil {
			return nil, 503
		}
		if result.MatchedCount == 0 {
			return nil, 409
		}
		latest, err := repository.MessagePage(ctx, c.DB, id, 0, 1, "")
		if err != nil {
			return nil, 503
		}
		if len(latest) > 0 {
			// Editing a message only refreshes the preview and revision.
			fields := summaryFields(&latest[0])
			update := bson.M{"$set": fields, "$inc": bson.M{"revision": int64(1)}}
			if fields["lastSubjectUserId"] == nil {
				update["$unset"] = bson.M{"lastSubjectUserId": ""}
			}
			if _, err := c.DB.Collection(api.ChatCollection).UpdateMany(ctx, bson.M{"id": id, "archivedAtIso": nil}, update); err != nil {
				return nil, 503
			}
		}
		if action == "delete" {
			if err := hideQuotes(ctx, rows, id, []string{message.ID}); err != nil {
				return nil, 503
			}
			archived := bson.M{"id": id, "archivedAtIso": bson.M{"$ne": nil}, "lastMessageId": message.ID}
			if _, err := c.DB.Collection(api.ChatCollection).UpdateMany(ctx, archived, hiddenPreview()); err != nil {
				return nil, 503
			}
		}
	}
	return c.MessageDTO(ctx, message, actor, true, snap.Records...)
}

// InsertMessage publishes and increments unread counts only for a newly inserted message.
func newChatMessage(id, key, actor, client string, u bson.M, sent time.Time, req dto.MessageRequest) *document.ChatMessage {
	name := cmp.Or(mapper.Text(u, "name"), actor)
	initials := cmp.Or(mapper.Text(u, "initials"), mapper.MessageInitials(name))
	gender := mapper.Gender(mapper.Text(u, "gender"))
	mine := false
	return &document.ChatMessage{
		MongoID: document.MessageID(id, key), ChatID: id, ID: key, ClientID: client, Sender: name,
		SenderAvatar: &document.ChatAvatarRecord{ID: actor, Initials: initials, Gender: gender},
		Text:         req.Text, Time: sent.Format("3:04 PM"), SentAtISO: util.ISO(sent), Mine: &mine, ReplyTo: req.ReplyTo,
		Reactions: []document.ChatMessageReactionRecord{}, ReadBy: []document.ChatReadAvatarRecord{}, Attachments: req.Attachments,
	}
}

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
		return c.MessageDTO(ctx, previous, actor, false, records...)
	}
	if reply != nil {
		rows := c.DB.Collection(document.ChatMessageCollection)
		var source document.ChatMessage
		err := rows.FindOne(ctx, bson.M{"chatId": m.ChatID, "id": reply.ID},
			options.FindOne().SetProjection(bson.M{"senderAvatar": 1, "sender": 1, "deletedAtIso": 1, "subjectUserId": 1, "text": 1})).Decode(&source)
		if err != nil && err != mongo.ErrNoDocuments {
			return nil, 503
		}
		reply.Sender = source.Sender
		if source.SubjectUserID != "" {
			reply.SubjectUserID, reply.Text, reply.Sender = source.SubjectUserID, source.Text, "System"
		}
		if source.SenderAvatar != nil {
			reply.SenderID = source.SenderAvatar.ID
		}
		if err == mongo.ErrNoDocuments || source.DeletedAtISO != "" {
			reply.SubjectUserID, reply.SenderID = "", ""
			reply.Sender = deletedSender
			reply.Text = unavailableQuote
		}
		result, err := rows.UpdateOne(ctx, bson.M{"_id": m.MongoID, "replyTo.id": reply.ID, "replyTo.sender": "", "replyTo.text": ""}, bson.M{"$set": bson.M{"replyTo": reply}})
		if err != nil {
			return nil, 503
		}
		if result.MatchedCount == 0 {
			// Concurrent redaction cleared both identifiers in storage.
			reply.SubjectUserID, reply.SenderID = "", ""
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
	return c.deliverMessage(ctx, m, actor, records, true)
}

func (c Chats) MessageDTO(ctx context.Context, m *document.ChatMessage, actor string, publish bool, rooms ...api.Chat) (bson.M, int) {
	if publish {
		return c.deliverMessage(ctx, m, actor, rooms, false)
	}
	profiles, err := c.Profiles(ctx, append(mapper.ProfileIDs([]document.ChatMessage{*m}), actor))
	if err != nil {
		return nil, 503
	}
	var members []string
	if len(rooms) > 0 {
		members = rooms[0].MemberIDs
	}
	return mapper.Message(m, actor, profiles, c.SystemText, members...), 200
}

func (c Chats) deliverMessage(ctx context.Context, m *document.ChatMessage, actor string, rooms []api.Chat, notify bool) (bson.M, int) {
	messageIDs := mapper.ProfileIDs([]document.ChatMessage{*m})
	var members []string
	for _, room := range rooms {
		members = append(members, room.OwnerUserID)
		members = append(members, room.MemberIDs...)
	}
	members = util.DistinctIDs(members)
	profiles, err := c.Profiles(ctx, append(append(messageIDs, actor), members...))
	if err != nil {
		return nil, 503
	}
	event := c.messageEvent(m, profiles, messageIDs, members)
	c.publish(ctx, event, rooms)
	if notify && m.SubjectUserID != "" {
		// One push payload is shared across recipients.
		event = maps.Clone(event)
		event["text"] = mapper.NoticeText(m.Text, m.SubjectUserID, nil, nil, nil)
	}
	if notify && c.notifyRecipients(ctx, rooms, m.ChatID, event, profiles, members) != nil {
		return nil, 503
	}
	return mapper.Message(m, actor, profiles, c.SystemText, members...), 200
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
		n := int32(min(count, math.MaxInt32))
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
	fields := bson.M{"lastMessageId": m.ID, "lastMessage": mapper.Summary(m), "lastSenderId": author, "dateIso": m.SentAtISO}
	if m.SubjectUserID != "" && m.DeletedAtISO == "" {
		fields["lastSubjectUserId"] = m.SubjectUserID
	}
	return fields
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
		current := int32(min(int64(previous)+1, math.MaxInt32))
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
		update := bson.M{"$set": next, "$inc": bson.M{"revision": int64(1)}}
		if m.SubjectUserID == "" {
			update["$unset"] = bson.M{"lastSubjectUserId": ""}
		}
		writes = append(writes, mongo.NewUpdateOneModel().SetFilter(bson.M{"_id": chat.MongoID, "archivedAtIso": nil}).SetUpdate(update))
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
