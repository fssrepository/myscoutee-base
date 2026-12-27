package transport

import (
	"net/http"
	"net/http/httptest"
	"strconv"
	"strings"
	"testing"

	"github.com/fssrepository/myscoutee-base/server/go/common/bootstrap"
	"github.com/fssrepository/myscoutee-base/server/go/domain/notifications/api"
	platform "github.com/fssrepository/myscoutee-base/server/go/domain/platform/transport"
)

func TestNotificationDeliveryValidatesWorkspaceAndPayload(t *testing.T) {
	active := platform.JobContext{Active: new(true), GroupID: new(strings.Repeat("g", 512))}
	valid := Command{Context: active, OperationID: strings.Repeat("a", 4096)}
	if !valid.Valid() {
		t.Fatal("valid scoped command rejected")
	}
	for _, q := range []Command{
		{}, {Context: platform.JobContext{Active: new(false), GroupID: new("workspace")}},
		{Context: platform.JobContext{Active: new(true), GroupID: new(strings.Repeat("g", 513))}},
		{Context: active, OperationID: valid.OperationID + "x"},
	} {
		if q.Valid() {
			t.Error("invalid delivery scope accepted")
		}
	}
	valid.Context = platform.JobContext{Active: new(false)}
	if !valid.Valid() {
		t.Error("inactive context without group rejected")
	}
	many := map[string]string{}
	for i := range 257 {
		many[strconv.Itoa(i)] = "v"
	}
	id, url, title, body := strings.Repeat("x", 512), strings.Repeat("x", 4096), strings.Repeat("x", 16384), strings.Repeat("x", 65536)
	valid.Intent = &api.NotificationIntent{Type: id, ClickURL: url, Title: title, Body: body, RecipientUserIDs: []string{id}, Payload: map[string]string{id: title}}
	if !valid.Valid() {
		t.Fatal("valid boundary rejected")
	}
	for _, v := range []api.NotificationIntent{
		{Type: id + "x"}, {BadgeURL: url + "x"}, {RecipientUserIDs: make([]string, 4097)}, {RecipientUserIDs: []string{id + "x"}},
		{Title: title + "x"}, {Body: body + "x"}, {Payload: many}, {Payload: map[string]string{id + "x": "ok"}}, {Payload: map[string]string{"ok": title + "x"}},
	} {
		valid.Intent = &v
		if valid.Valid() {
			t.Error("oversized intent accepted")
		}
	}
	valid.Intent = &api.NotificationIntent{}
	if !valid.Valid() || platform.ValidIDs(nil) {
		t.Error("missing optional recipients treated as explicit IDs")
	}
}

func TestNotificationPrivacyRegistersBothActions(t *testing.T) {
	const name = "MYSCOUTEE_REMOTE_NOTIFICATION_PRIVACY_COMMAND_TOKEN"
	t.Setenv(name, "")
	mux := http.NewServeMux()
	if err := RegisterPrivacy(mux, bootstrap.Databases{}); err == nil {
		t.Fatal("missing credential ignored")
	}
	t.Setenv(name, strings.Repeat("x", 43))
	if err := RegisterPrivacy(mux, bootstrap.Databases{}); err != nil {
		t.Fatal(err)
	}
	for _, path := range []string{PurgeDeliveryData.Path, AnonymizeRuleAuthors.Path} {
		if _, pattern := mux.Handler(httptest.NewRequest("POST", path, nil)); pattern != "POST "+path {
			t.Error("unbound privacy action", path)
		}
	}
}
