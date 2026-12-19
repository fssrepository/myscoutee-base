package transport

import (
	"github.com/fssrepository/myscoutee-base/server/go/common/bootstrap"
	support "github.com/fssrepository/myscoutee-base/server/go/common/transport"
	"github.com/fssrepository/myscoutee-base/server/go/domain/notifications/service"
	"net/http"
)

var NotificationPrivacy = support.Binding{Name: "notification-privacy", Credential: "COMMAND_TOKEN"}
var PurgeDeliveryData = support.PrivacyAction{Binding: NotificationPrivacy, Path: "/_internal/v1/notifications/notification-privacy/purge-delivery-data", Operation: "purge-delivery-data"}
var AnonymizeRuleAuthors = support.PrivacyAction{Binding: NotificationPrivacy, Path: "/_internal/v1/notifications/notification-privacy/anonymize-rule-authors", Operation: "anonymize-rule-authors"}

func RegisterPrivacy(mux *http.ServeMux, db bootstrap.Databases) error {
	if err := PurgeDeliveryData.Register(mux, db, service.PurgeDeliveryData); err != nil {
		return err
	}
	return AnonymizeRuleAuthors.Register(mux, db, service.AnonymizeRuleAuthors)
}
