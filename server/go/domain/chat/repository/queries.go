package repository

import (
	"context"
	"strings"

	"go.mongodb.org/mongo-driver/v2/bson"
	"go.mongodb.org/mongo-driver/v2/mongo"
	"go.mongodb.org/mongo-driver/v2/mongo/options"

	mongostore "github.com/fssrepository/myscoutee-base/server/go/common/mongo"
	"github.com/fssrepository/myscoutee-base/server/go/domain/chat/document"
)

func ActiveShares(ctx context.Context, db *mongo.Database, chat string, user string, kind string) ([]document.ChatMessage, error) {
	c := db.Collection(document.ChatMessageCollection)
	filter := bson.M{"chatId": chat, "senderAvatar.id": user, "deletedAtIso": bson.M{"$in": bson.A{nil, ""}}, "attachments.type": kind}
	return mongostore.Find[document.ChatMessage](ctx, c, filter)
}

func PrivacyBatch(ctx context.Context, db *mongo.Database, chat, after string) ([]document.ChatMessage, error) {
	c := db.Collection(document.ChatMessageCollection)
	return mongostore.Find[document.ChatMessage](ctx, c, bson.M{"chatId": chat, "id": bson.M{"$gt": after}}, options.Find().SetSort(bson.M{"id": 1}).SetLimit(100))
}

func messageFilter(chat, cutoff string) bson.M {
	filter := bson.M{"chatId": chat}
	if cutoff != "" {
		filter["sentAtIso"] = bson.M{"$lte": cutoff}
	}
	return filter
}

func MessagePage(ctx context.Context, db *mongo.Database, chat string, skip, limit int64, cutoff string) ([]document.ChatMessage, error) {
	c := db.Collection(document.ChatMessageCollection)
	filter := messageFilter(chat, cutoff)
	opts := options.Find()
	if cutoff == "" {
		opts.SetProjection(bson.M{"previousText": 0})
	}
	return mongostore.Find[document.ChatMessage](ctx, c, filter, opts.SetSort(bson.D{{Key: "sentAtIso", Value: -1}, {Key: "id", Value: -1}}).SetSkip(skip).SetLimit(limit))
}

func MessageCount(ctx context.Context, db *mongo.Database, chat, cutoff string) (int64, error) {
	c := db.Collection(document.ChatMessageCollection)
	filter := messageFilter(chat, cutoff)
	return c.CountDocuments(ctx, filter)
}

func MessagesAfter(ctx context.Context, db *mongo.Database, chat string, sinceISO, messageID, cutoff string) (int64, error) {
	c := db.Collection(document.ChatMessageCollection)
	filter := messageFilter(chat, cutoff)
	filter["$or"] = bson.A{
		bson.M{"sentAtIso": bson.M{"$gt": sinceISO}},
		bson.M{"sentAtIso": sinceISO, "id": bson.M{"$gt": messageID}},
	}
	return c.CountDocuments(ctx, filter)
}

func Message(ctx context.Context, db *mongo.Database, chat string, message string) (*document.ChatMessage, error) {
	c := db.Collection(document.ChatMessageCollection)
	filter := bson.M{"chatId": chat, "id": message}
	return mongostore.One[document.ChatMessage](c.FindOne(ctx, filter))
}

func Messages(ctx context.Context, db *mongo.Database, chat string, ids []string) ([]document.ChatMessage, error) {
	c := db.Collection(document.ChatMessageCollection)
	filter := bson.M{"chatId": chat, "id": bson.M{"$in": ids}}
	return mongostore.Find[document.ChatMessage](ctx, c, filter)
}

func SharingAttachment(ctx context.Context, db *mongo.Database, kind string, entity string) ([]document.ChatMessage, error) {
	c := db.Collection(document.ChatMessageCollection)
	filter := bson.M{"messageAttachmentKeys": document.AttachmentKey(kind, entity)}
	return mongostore.Find[document.ChatMessage](ctx, c, filter)
}

func MessagesBySender(ctx context.Context, db *mongo.Database, user string) ([]document.ChatMessage, error) {
	c := db.Collection(document.ChatMessageCollection)
	filter := bson.M{"messageSenderUserIds": strings.TrimSpace(user)}
	return mongostore.Find[document.ChatMessage](ctx, c, filter)
}

func MessagesReadBy(ctx context.Context, db *mongo.Database, user string) ([]document.ChatMessage, error) {
	c := db.Collection(document.ChatMessageCollection)
	filter := bson.M{"messageReadByUserIds": strings.TrimSpace(user)}
	return mongostore.Find[document.ChatMessage](ctx, c, filter)
}

func MessagesReactedBy(ctx context.Context, db *mongo.Database, user string) ([]document.ChatMessage, error) {
	c := db.Collection(document.ChatMessageCollection)
	filter := bson.M{"messageReactionUserIds": strings.TrimSpace(user)}
	return mongostore.Find[document.ChatMessage](ctx, c, filter)
}

func MessagesByPollVoter(ctx context.Context, db *mongo.Database, user string) ([]document.ChatMessage, error) {
	c := db.Collection(document.ChatMessageCollection)
	filter := bson.M{"pollVoterUserIds": strings.TrimSpace(user)}
	return mongostore.Find[document.ChatMessage](ctx, c, filter)
}
