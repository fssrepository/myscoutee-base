package transport

import (
	"context"
	"github.com/fssrepository/myscoutee-base/server/go/common/bootstrap"
	support "github.com/fssrepository/myscoutee-base/server/go/common/transport"
	"github.com/fssrepository/myscoutee-base/server/go/domain/chat/service"
	media "github.com/fssrepository/myscoutee-base/server/go/domain/media/service"
	"go.mongodb.org/mongo-driver/v2/mongo"
	"net/http"
)

var ChatPrivacy = support.Binding{Name: "chat-privacy", Credential: "COMMAND_TOKEN"}
var PurgeUserChatActivity = support.PrivacyAction{Binding: ChatPrivacy, Path: "/_internal/v1/chat/chat-privacy/purge-user-chat-activity", Operation: "purge-user-chat-activity"}

func RegisterPrivacy(mux *http.ServeMux, db bootstrap.Databases) error {
	var store media.ObjectStore
	if s := media.NewObjectStore(); s != nil {
		store = s
	}
	return PurgeUserChatActivity.Register(mux, db, func(ctx context.Context, database *mongo.Database, user string) error {
		p, _ := support.Verified(ctx)
		return service.PurgeUserChatActivity(ctx, database, media.Storage{Store: store, Demo: p.Mode == support.Demo}, user)
	})
}
