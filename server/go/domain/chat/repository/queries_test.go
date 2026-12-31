package repository

import (
	"context"
	"github.com/fssrepository/myscoutee-base/server/go/domain/chat/document"
	mt "github.com/fssrepository/myscoutee-base/server/go/internal/mongotest"
	"go.mongodb.org/mongo-driver/v2/bson"
	"go.mongodb.org/mongo-driver/v2/mongo"
	"testing"
)

func TestChatShareAndPrivacyFilters(t *testing.T) {
	ctx := t.Context()
	reply := mt.Rows("messages", bson.M{})
	f := mt.New(t, reply, reply, reply, reply, reply, reply)
	if rows, err := ActiveShares(ctx, f.DB, "room", "u", "file"); err != nil || len(rows) != 1 {
		t.Fatal(rows, err)
	}
	filter := f.Commands[0].Lookup("filter").Document()
	if filter.Lookup("chatId").StringValue() != "room" || filter.Lookup("senderAvatar.id").StringValue() != "u" || filter.Lookup("attachments.type").StringValue() != "file" || filter.Lookup("deletedAtIso", "$in", "1").StringValue() != "" {
		t.Fatal(filter)
	}
	if _, err := SharingAttachment(ctx, f.DB, "file", "123"); err != nil || f.Commands[1].Lookup("filter", "messageAttachmentKeys").StringValue() != document.AttachmentKey("file", "123") {
		t.Fatal(err)
	}
	for i, q := range []struct {
		key  string
		find func(context.Context, *mongo.Database, string) ([]document.ChatMessage, error)
	}{
		{"messageSenderUserIds", MessagesBySender}, {"messageReadByUserIds", MessagesReadBy}, {"messageReactionUserIds", MessagesReactedBy}, {"pollVoterUserIds", MessagesByPollVoter},
	} {
		rows, err := q.find(ctx, f.DB, " u ")
		if err != nil || len(rows) != 1 || f.Commands[i+2].Lookup("filter", q.key).StringValue() != "u" {
			t.Fatal(q.key, rows, err)
		}
	}
}
