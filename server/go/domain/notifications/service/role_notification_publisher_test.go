package service

import (
	accounts "github.com/fssrepository/myscoutee-base/server/go/domain/accounts/api"
	"github.com/fssrepository/myscoutee-base/server/go/domain/platform/config"
	platform "github.com/fssrepository/myscoutee-base/server/go/domain/platform/service"
	mt "github.com/fssrepository/myscoutee-base/server/go/internal/mongotest"
	"go.mongodb.org/mongo-driver/v2/bson"
	"testing"
)

func TestRolePublisherScopesRecipientsAndAttention(t *testing.T) {
	settings := notificationRows(bson.M{"adminEmails": bson.A{"admin@example.org", "both@example.org"}})
	roles := notificationRows(
		bson.M{"userId": "child", "workspaceGroupId": "space", "operator": true},
		bson.M{"userId": "other", "email": "former@example.org"},
		bson.M{"userId": "both", "email": "both@example.org", "operator": true},
		bson.M{"userId": "admin", "email": "admin@example.org"})
	operator := notificationResult(bson.M{"_id": "first", "entityType": "operator", "notificationType": "release-available", "recipientUserIds": bson.A{"both"}})
	admin := notificationResult(bson.M{"_id": "second", "entityType": "app-admin", "recipientUserIds": bson.A{"admin"}})
	for _, tc := range []struct {
		name    string
		replies []bson.D
		fail    bool
	}{
		{"role lookup", []bson.D{mt.Failure()}, true},
		{"outbox", []bson.D{roles, notificationRows(), mt.Failure()}, true},
		{"webhook", []bson.D{roles, notificationRows(), operator, mt.Failure(), notificationModified(1), mt.Failure()}, true},
		{"delivered", []bson.D{roles, notificationRows(), operator, mt.Failure(), notificationModified(1), notificationRows(), notificationRows(), admin, mt.Failure(), notificationModified(1)}, false},
	} {
		t.Run(tc.name, func(t *testing.T) {
			r, c := notificationFixture(t, append([]bson.D{settings}, tc.replies...)...)
			p := RolePublisher{Outbox: Outbox{Demo: true, DB: r.DB, Routing: Routing{InboxAccounts: func(bool) accounts.DeliveryAccounts { return &notificationAccounts{} }}}, Config: &config.Runtime{OperatorUser: " BOTH@example.org ", BootstrapEmail: "root@example.org"}, Settings: platform.NewSettings(t.Context(), r.DB, nil)}
			if err := p.Publish(t.Context(), RoleEvent{ID: " "}); err != nil || len(*c) != 1 {
				t.Fatal(err)
			}
			e := RoleEvent{ID: "release", Kind: "release-available", Operators: true, Admins: true, OperatorTarget: "updates", Parameters: map[string]string{"version": "2"}}
			err := p.Publish(t.Context(), e)
			if (err != nil) != tc.fail || len(*c) != len(tc.replies)+1 {
				t.Fatal(err, len(*c))
			}
			if tc.fail {
				return
			}
			for _, want := range []struct {
				idx               int
				user, scope, path string
			}{{3, "both", "app-admin:operator", "/operator?notificationTarget=updates"}, {8, "admin", "app-admin", "/admin"}} {
				cmd := (*c)[want.idx]
				row := cmd.Lookup("update", "$setOnInsert").Document()
				if cmd.Lookup("query", "_id").StringValue() != "operation:"+digest("role:release-available:release:"+want.user) || row.Lookup("recipientScope").StringValue() != want.scope || row.Lookup("clickUrl").StringValue() != want.path || row.Lookup("payload", "version").StringValue() != "2" {
					t.Fatal(cmd)
				}
			}
			if len(e.Parameters) != 1 {
				t.Fatal(e.Parameters)
			}
		})
	}
}

func TestSingleRoleAudienceRejectsUnqualifiedProfiles(t *testing.T) {
	for _, operators := range []bool{false, true} {
		f := mt.New(t, notificationRows(bson.M{"adminEmails": bson.A{"admin@example.org"}}), notificationRows(bson.M{"userId": "missing"}, bson.M{"userId": "former", "email": "former@example.org"}))
		p := RolePublisher{Outbox: Outbox{DB: f.DB}, Config: &config.Runtime{OperatorUser: "operator@example.org"}, Settings: platform.NewSettings(t.Context(), f.DB, nil)}
		if err := p.Publish(t.Context(), RoleEvent{ID: "event", Operators: operators, Admins: !operators}); err != nil || len(f.Commands) != 2 {
			t.Fatal(err, len(f.Commands))
		}
		want := "admin@example.org"
		if operators {
			want = "operator@example.org"
		}
		if email := f.Commands[1].Lookup("filter", "email", "$in", "0").StringValue(); email != want {
			t.Fatal(email)
		}
	}
}
