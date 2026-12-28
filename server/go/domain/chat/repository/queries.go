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
	return MessagesBefore(ctx, db, chat, skip, limit, cutoff, "", "")
}

func MessagesBefore(ctx context.Context, db *mongo.Database, chat string, skip, limit int64, cutoff, at, id string) ([]document.ChatMessage, error) {
	filter := messageFilter(chat, cutoff)
	if at != "" {
		filter["$or"] = bson.A{
			bson.M{"sentAtIso": bson.M{"$lt": at}},
			bson.M{"sentAtIso": at, "id": bson.M{"$lt": id}},
		}
	}
	opts := options.Find()
	if cutoff == "" {
		opts.SetProjection(bson.M{"previousText": 0})
	}
	return mongostore.Find[document.ChatMessage](ctx, db.Collection(document.ChatMessageCollection), filter, opts.SetSort(bson.D{{Key: "sentAtIso", Value: -1}, {Key: "id", Value: -1}}).SetSkip(skip).SetLimit(limit))
}

func MessageCount(ctx context.Context, db *mongo.Database, chat, cutoff string) (int64, error) {
	c := db.Collection(document.ChatMessageCollection)
	filter := messageFilter(chat, cutoff)
	return c.CountDocuments(ctx, filter)
}

// TargetBoundary finds the row just before the target's page. Walking from
// the target in reverse keeps the skip smaller than one page even for old messages.
func TargetBoundary(ctx context.Context, db *mongo.Database, chat string, target *document.ChatMessage, cutoff string, limit int64) (*document.ChatMessage,error) {
	c := db.Collection(document.ChatMessageCollection)
	filter := messageFilter(chat, cutoff)
	filter["$or"] = bson.A{
		bson.M{"sentAtIso": bson.M{"$gt": target.SentAtISO}},
		bson.M{"sentAtIso": target.SentAtISO, "id": bson.M{"$gt": target.ID}},
	}
	newer,err:=c.CountDocuments(ctx,filter)
	if err!=nil || newer<limit {return nil,err}
	opts:=options.FindOne().SetProjection(bson.M{"_id":0,"id":1,"sentAtIso":1}).SetSort(bson.D{{Key:"sentAtIso",Value:1},{Key:"id",Value:1}}).SetSkip(newer%limit)
	return mongostore.One[document.ChatMessage](c.FindOne(ctx,filter,opts))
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
