package config

import (
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"

	support "github.com/fssrepository/myscoutee-base/server/go/common/transport"
	"github.com/fssrepository/myscoutee-base/server/go/domain/accounts/document"
	"github.com/fssrepository/myscoutee-base/server/go/domain/accounts/service"
	chat "github.com/fssrepository/myscoutee-base/server/go/domain/chat/transport"
	help "github.com/fssrepository/myscoutee-base/server/go/domain/help/transport"
	notifications "github.com/fssrepository/myscoutee-base/server/go/domain/notifications/transport"
)

func TestAccountPrivacyBindsEachOwnerAndScope(t *testing.T) {
	owners := []string{"CHAT", "NOTIFICATION", "HELP"}
	mux := http.NewServeMux()
	srv := httptest.NewServer(mux)
	defer srv.Close()
	for _, owner := range owners {
		t.Setenv("MYSCOUTEE_REMOTE_"+owner+"_PRIVACY_URL", "")
	}
	tokens := map[string]string{}
	for _, owner := range owners {
		if actions, err := AccountPrivacy(); err == nil || actions != nil {
			t.Fatal("configured without", owner)
		}
		prefix := "MYSCOUTEE_REMOTE_" + owner + "_PRIVACY_"
		tokens[owner] = strings.Repeat(owner[:1], 43)
		t.Setenv(prefix+"URL", srv.URL)
		t.Setenv(prefix+"COMMAND_TOKEN", tokens[owner])
		t.Setenv(prefix+"ALLOW_INSECURE_HTTP", "true")
	}
	actions, err := AccountPrivacy()
	if err != nil {
		t.Fatal(err)
	}
	p := &service.PurgeContext{Group: new("workspace"), Job: &document.AccountPurgeJob{UserID: "member"}}
	p.Storage.Demo = true
	for _, tc := range []struct {
		owner, path string
		action      service.PurgeAction
	}{
		{"CHAT", chat.PurgeUserChatActivity.Path, actions.Chat},
		{"NOTIFICATION", notifications.PurgeDeliveryData.Path, actions.Delivery},
		{"NOTIFICATION", notifications.AnonymizeRuleAuthors.Path, actions.Rules},
		{"HELP", help.AnonymizeAuthors.Path, actions.Help},
	} {
		mux.HandleFunc("POST "+tc.path, func(w http.ResponseWriter, r *http.Request) {
			var cmd support.UserCommand
			if r.Header.Get("Authorization") != "Bearer "+tokens[tc.owner] || r.Header.Get(support.ModeHeader) != "DEMO" || json.NewDecoder(r.Body).Decode(&cmd) != nil || !cmd.Valid() || cmd.UserID != "member" || cmd.Scope.GroupID == nil || *cmd.Scope.GroupID != "workspace" {
				w.WriteHeader(400)
				return
			}
			w.Header().Set("Content-Type", "application/json")
			json.NewEncoder(w).Encode(support.Receipt{Completed: true})
		})
		if err := tc.action(t.Context(), p); err != nil {
			t.Fatal(tc.path, err)
		}
	}
}
