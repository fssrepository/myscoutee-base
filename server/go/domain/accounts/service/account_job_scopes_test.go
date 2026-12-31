package service

import (
	"context"
	"errors"
	"testing"

	jobs "github.com/fssrepository/myscoutee-base/server/go/domain/notifications/service"
	mt "github.com/fssrepository/myscoutee-base/server/go/internal/mongotest"
	"go.mongodb.org/mongo-driver/v2/bson"
	"go.mongodb.org/mongo-driver/v2/mongo"
)

func TestAccountLookupFailuresAndEmptyIDs(t *testing.T) {
	ctx := t.Context()
	f := mt.New(t, mt.Failure(), mt.Failure(), mt.Failure())
	c := Consents{DB: f.DB}
	if got, err := c.ForRevisionOrLatest(ctx, "u", "rev"); got != nil || err == nil {
		t.Fatal(got, err)
	}
	if got, err := c.Record(ctx, "u", "rev", 1, nil, ""); got != nil || err == nil {
		t.Fatal(got, err)
	}
	if _, err := HiddenPeerIDs(ctx, f.DB, bson.M{"userId": "u"}); err == nil {
		t.Fatal("lost distinct error")
	}
	if err := RecordSessionAction(ctx, nil, " ", "", "", ""); err != nil {
		t.Fatal(err)
	}
	if ok, err := (Lifecycle{}).ScheduleDeletion(ctx, Accounts{}, " ", ""); ok || err != nil {
		t.Fatal(ok, err)
	}
}

func TestJobOwnershipByWorkspace(t *testing.T) {
	ctx := t.Context()
	group := "team"
	scope := PurgeScope{WorkspaceGroups: map[string]string{"w": group}}
	if got := scope.WorkspaceCriteria(nil)["$nin"].([]string); len(got) != 1 || got[0] != "w" {
		t.Fatal(got)
	}
	users := mt.Rows("users", bson.M{"userId": "a", "workspaceGroupId": "w"}, bson.M{"userId": "b"})
	f := mt.New(t, users, users, users, mt.Rows("users", bson.M{"userId": "b"}))
	fail := errors.New("workspace")
	var result error
	routing := jobs.Routing{Workspaces: func(_ context.Context, _ *mongo.Database, ids []string) (map[string]jobs.Workspace, error) {
		if len(ids) != 1 || ids[0] != "w" {
			t.Fatal(ids)
		}
		return map[string]jobs.Workspace{"w": {BaseID: group}}, result
	}}
	ids := []string{"a", "b"}
	if got, err := MatchingOwners(ctx, f.DB, routing, nil, ids); err != nil || got["a"] || !got["b"] {
		t.Fatal(got, err)
	}
	if got, err := MatchingOwners(ctx, f.DB, routing, &group, ids); err != nil || !got["a"] || got["b"] {
		t.Fatal(got, err)
	}
	result = fail
	if _, err := MatchingOwners(ctx, f.DB, routing, nil, ids); err != fail {
		t.Fatal(err)
	}
	if got, err := MatchingOwners(ctx, f.DB, routing, nil, ids); err != nil || !got["b"] {
		t.Fatal(got, err)
	}
}
