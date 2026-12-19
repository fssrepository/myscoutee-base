package transport

import (
	"github.com/fssrepository/myscoutee-base/server/go/common/bootstrap"
	support "github.com/fssrepository/myscoutee-base/server/go/common/transport"
	"github.com/fssrepository/myscoutee-base/server/go/domain/help/service"
	"net/http"
)

var HelpPrivacy = support.Binding{Name: "help-privacy", Credential: "COMMAND_TOKEN"}
var AnonymizeAuthors = support.PrivacyAction{Binding: HelpPrivacy, Path: "/_internal/v1/help/help-privacy/anonymize-authors", Operation: "anonymize-authors"}

func RegisterPrivacy(mux *http.ServeMux, db bootstrap.Databases) error {
	return AnonymizeAuthors.Register(mux, db, service.AnonymizeAuthors)
}
