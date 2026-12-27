package service

import (
	"context"
	"errors"
	"slices"
	"testing"
	"time"

	"github.com/fssrepository/myscoutee-base/server/go/common/util"
	"github.com/fssrepository/myscoutee-base/server/go/domain/accounts/document"
	media "github.com/fssrepository/myscoutee-base/server/go/domain/media/service"
	mt "github.com/fssrepository/myscoutee-base/server/go/internal/mongotest"
	"go.mongodb.org/mongo-driver/v2/bson"
	"go.mongodb.org/mongo-driver/v2/mongo"
)

type purgeProduct struct {
	ProductPurge
	failAt string
	stages []string
}

func (p *purgeProduct) step(stage string) error {
	p.stages = append(p.stages, stage)
	if stage == p.failAt {
		return errors.New("failed " + stage)
	}
	return nil
}
func (p *purgeProduct) Scope(context.Context, *mongo.Database, *string) (PurgeScope, error) {
	return PurgeScope{Days: 30, WorkspaceGroups: map[string]string{"a": "team", "b": "another"}}, p.step("scope")
}
func (p *purgeProduct) BeforeChat(context.Context, *PurgeContext) error { return p.step("before-chat") }
func (p *purgeProduct) References(context.Context, *PurgeContext) error { return p.step("references") }
func (p *purgeProduct) Unlink(context.Context, *PurgeContext) error     { return p.step("unlink") }
func (p *purgeProduct) chat(context.Context, *mongo.Database, media.Storage, string) error {
	return p.step("chat")
}

type purgeObjects struct {
	media.ObjectStore
	product *purgeProduct
}

func (s purgeObjects) Delete(_ context.Context, key string) error {
	return s.product.step("delete:" + key)
}

func TestPurgeResumesExpiredOnboardingAndRetainsIdentityUntilCleanupFinishes(t *testing.T) {
	now := time.Now().UTC()
	deleted := util.ISO(now.AddDate(0, 0, -30))
	user := bson.M{"_id": "row", "userId": "account", "workspaceGroupId": "a", "profileStatus": "onboarding", "deletedAtIso": deleted, "images": bson.A{"avatar"}}
	job := document.AccountPurgeJob{ID: "intent", UserID: "account", BaseGroupID: "team", Status: "failed", StartedAtISO: deleted, NextRetryAtISO: util.ISO(now)}
	queue := mt.Rows("accountPurgeJobs", job)
	job.Status = "running"
	job.LockedUntilISO = util.ISO(now.Add(30 * time.Minute))
	running := mt.Value(job)
	stages := []string{"scope", "delete:avatar", "before-chat", "chat", "references", "unlink"}
	for _, tc := range []struct {
		name, failAt string
		marks, steps int
	}{
		{"media", "delete:avatar", 1, 2},
		{"product before chat", "before-chat", 1, 3},
		{"chat", "chat", 2, 4},
		{"references", "references", 3, 5},
		{"unlink", "unlink", 4, 6},
		{"complete", "", 5, 6},
	} {
		t.Run(tc.name, func(t *testing.T) {
			product := &purgeProduct{failAt: tc.failAt}
			purge := DeletedAccountPurge{Product: product, Store: purgeObjects{product: product}, Chat: product.chat}
			replies := []bson.D{loginRows(), loginRows(), queue, loginRows(user), running}
			for range tc.marks {
				replies = append(replies, running)
			}
			want := 0
			if tc.failAt == "" {
				replies = append(replies, mt.Written(1), mt.Value(document.AccountPurgeJob{Status: "completed"}))
				want = 1
			} else {
				replies = append(replies, mt.Value(document.AccountPurgeJob{Status: "failed"}))
			}
			f := mt.New(t, replies...)
			run := deletionRun(f, now)
			run.Group = new("team")
			n, err := purge.process(t.Context(), run)
			if err != nil || n != want || len(f.Commands) != len(replies) || !slices.Equal(product.stages, stages[:tc.steps]) {
				t.Fatalf("purged %d, stages %v, commands %d, %v", n, product.stages, len(f.Commands), err)
			}
			if f.Commands[4].Lookup("update", "$set", "startedAtIso").StringValue() != deleted {
				t.Error("original start time changed")
			}
			last := f.Commands[len(f.Commands)-1]
			if tc.failAt != "" {
				fields := last.Lookup("update", "$set").Document()
				if fields.Lookup("status").StringValue() != "failed" || fields.Lookup("lastError").StringValue() != "failed "+tc.failAt ||
					fields.Lookup("retryCount").AsInt64() != 1 || last.Lookup("update", "$unset", "userId").Type != 0 {
					t.Errorf("retry: %s", last)
				}
				for _, cmd := range f.Commands {
					if cmd.Lookup("delete").Type != 0 {
						t.Fatalf("removed identity after %s failed", tc.failAt)
					}
				}
				return
			}
			match := f.Commands[len(f.Commands)-2].Lookup("deletes", "0", "q").Document()
			if match.Lookup("profileStatus").StringValue() != "onboarding" || match.Lookup("deletedAtIso").StringValue() != deleted ||
				match.Lookup("userId").StringValue() != "account" || match.Lookup("_id").StringValue() != "row" {
				t.Errorf("identity filter: %s", match)
			}
			if last.Lookup("update", "$set", "status").StringValue() != "completed" || last.Lookup("update", "$unset", "userId").Type == 0 {
				t.Errorf("completion: %s", last)
			}
		})
	}
}

func TestPurgePendingQueueSkipsChangedOrUnownedProfiles(t *testing.T) {
	now := time.Now().UTC()
	job := func(user, group string) bson.M {
		return bson.M{"userId": user, "baseGroupId": group, "status": "pending"}
	}
	locked := job("locked", "team")
	locked["status"], locked["lockedUntilIso"] = "running", util.ISO(now.Add(time.Hour))
	queue := mt.Rows("accountPurgeJobs", job("", "team"), locked, job("foreign", "another"),
		job("missing-date", "team"), job("too-recent", "team"), job("moved", "team"))
	f := mt.New(t, loginRows(bson.M{"userId": "foreign", "workspaceGroupId": "b"}, bson.M{}), loginRows(), queue,
		loginRows(bson.M{"profileStatus": "deleted", "workspaceGroupId": "a"}),
		loginRows(bson.M{"profileStatus": "onboarding", "deletedAtIso": util.ISO(now), "workspaceGroupId": "a"}),
		loginRows(bson.M{"profileStatus": "deleted", "deletedAtIso": util.ISO(now.AddDate(0, 0, -35)), "workspaceGroupId": "b"}))
	run := deletionRun(f, now)
	run.Group = new("team")
	product := new(purgeProduct)
	n, err := (DeletedAccountPurge{Product: product}).process(t.Context(), run)
	if err != nil || n != 0 || len(f.Commands) != 6 || len(product.stages) != 1 {
		t.Fatalf("%d purged, %d commands, %v", n, len(f.Commands), err)
	}
	for i, user := range []string{"missing-date", "too-recent", "moved"} {
		if got := f.Commands[i+3].Lookup("filter", "userId").StringValue(); got != user {
			t.Errorf("read %q, want %q", got, user)
		}
	}
}
func TestPurgeLocalReferencesStopAtFirstFailure(t *testing.T) {
	// Template removes its own references. The full Server provides ProductPurge.
	resources := []string{
		"userFriendships", "integrationTokens", "mcpAuthorizations", "mcpEventSubscriptions", "integrationWebhookDeliveries",
		"privacyConsents", "accountDeletionWarnings", "userSessionActions", "notificationOutbox",
		"userNotifications", "userNotifications", "userNotifications", "userNotifications",
		"helpCenterAudit", "helpCenterRevisions", "helpCenterRevisions", "notificationRuleConfigs", "notificationRuleConfigs",
	}
	for stop := -1; stop < len(resources); stop++ {
		name := "all references"
		if stop >= 0 {
			name = resources[stop]
		}
		t.Run(name, func(t *testing.T) {
			job := document.AccountPurgeJob{ID: "intent", UserID: "u", Status: "running"}
			running := mt.Value(job)
			replies := []bson.D{running, running, running}
			for i := range resources {
				if i == stop {
					replies = append(replies, mt.Failure())
					break
				}
				replies = append(replies, mt.Written(1))
			}
			if stop < 0 {
				replies = append(replies, running, mt.Written(1), mt.Written(1))
			}
			f := mt.New(t, replies...)
			user := bson.M{"_id": "row", "profileStatus": "deleted", "deletedAtIso": "2026-03-01T10:00:00Z", "accountPurgePendingCounterTracked": true}
			purge := DeletedAccountPurge{Chat: new(purgeProduct).chat}
			pc := &PurgeContext{DB: f.DB, Job: &job}
			err := purge.cleanup(t.Context(), pc, user)
			if (err != nil) != (stop >= 0) || len(f.Commands) != len(replies) {
				t.Fatalf("step %d: commands %d, want %d, %v", stop, len(f.Commands), len(replies), err)
			}
			if stop >= 0 {
				failed := f.Commands[len(f.Commands)-1]
				if collection, _ := failed.Lookup("delete").StringValueOK(); collection != name {
					if collection, _ = failed.Lookup("update").StringValueOK(); collection != name {
						t.Errorf("failed command: %s", failed)
					}
				}
				return
			}
			count := f.Commands[len(f.Commands)-1].Lookup("updates", "0").Document()
			if count.Lookup("q", "ruleKey").StringValue() != accountPurgeRule ||
				count.Lookup("u", "1", "$set", "runState.pendingCount", "$max", "1", "$add", "1").AsInt64() != -1 {
				t.Errorf("pending counter: %s", count)
			}
		})
	}
}

func TestPurgeStopsOnLostLeaseAndConditionalDelete(t *testing.T) {
	for _, stage := range []string{"profile-media", "chat-activity", "referenced-documents", "global-identity-unlink", "delete-user", "identity changed", "delete unavailable"} {
		t.Run(stage, func(t *testing.T) {
			product := new(purgeProduct)
			job := document.AccountPurgeJob{ID: "intent", UserID: "u", Status: "running"}
			running := mt.Value(job)
			replies := []bson.D{running}
			for _, mark := range []string{"profile-media", "chat-activity", "referenced-documents", "global-identity-unlink", "delete-user"} {
				if mark == stage {
					replies = append(replies, mt.Value(nil))
					break
				}
				replies = append(replies, running)
			}
			switch stage {
			case "identity changed":
				replies = append(replies, mt.Written(0), running)
			case "delete unavailable":
				replies = append(replies, mt.Failure(), running)
			}
			f := mt.New(t, replies...)
			purge := DeletedAccountPurge{Product: product, Chat: product.chat}
			pc := &PurgeContext{DB: f.DB, Job: &job}
			ok, err := purge.purgeUser(t.Context(), pc, bson.M{"_id": "row", "accountPurgePendingCounterTracked": true}, time.Now())
			if ok || err != nil || len(f.Commands) != len(replies) {
				t.Fatalf("cleaned %v, commands %d, %v", ok, len(f.Commands), err)
			}
			last := f.Commands[len(f.Commands)-1].Lookup("update", "$set").Document()
			if stage == "identity changed" || stage == "delete unavailable" {
				if last.Lookup("status").StringValue() != "failed" {
					t.Errorf("lost identity did not queue a retry: %s", last)
				}
			} else if last.Lookup("stage").StringValue() != stage {
				t.Errorf("cleanup continued beyond %s: %s", stage, last)
			}
		})
	}
}

func TestPurgeNeverDiscardsUnfinishedProductWork(t *testing.T) {
	for _, job := range []document.AccountPurgeJob{
		{OwnedEventIDs: []string{"event"}}, {OwnedAssetIDs: []string{"asset"}},
	} {
		if err := (DeletedAccountPurge{}).cleanup(t.Context(), &PurgeContext{Job: &job}, nil); err == nil {
			t.Error("missing product owner accepted")
		}
	}
	job := document.AccountPurgeJob{ID: "job", UserID: "u", OwnedEventIDs: []string{"event"}, OwnedAssetIDs: []string{"asset"}}
	f := mt.New(t, mt.Value(job))
	pc := &PurgeContext{DB: f.DB, Job: &job}
	if err := pc.RememberOwned(t.Context(), []string{"event", "new"}, []string{"other", "asset"}); err != nil {
		t.Fatal(err)
	}
	var saved document.AccountPurgeJob
	if err := bson.Unmarshal(f.Commands[0].Lookup("update", "$set").Document(), &saved); err != nil {
		t.Fatal(err)
	}
	if !slices.Equal(saved.OwnedEventIDs, []string{"event", "new"}) || !slices.Equal(saved.OwnedAssetIDs, []string{"asset", "other"}) {
		t.Errorf("saved events %v and assets %v", saved.OwnedEventIDs, saved.OwnedAssetIDs)
	}
}
func TestPurgeDoesNotStartUnclaimedOrUnavailableJobs(t *testing.T) {
	now := time.Now().UTC()
	t.Setenv("USERS_ACCOUNT_PURGE_WINDOW_DAYS", "not configured")
	expired := loginRows(bson.M{"userId": "u", "profileStatus": "deleted", "deletedAtIso": util.ISO(now.AddDate(0, 0, -31))})
	pending := mt.Rows("accountPurgeJobs", document.AccountPurgeJob{ID: "intent", UserID: "u", Status: "pending"})
	empty := mt.Rows("accountPurgeJobs")
	completed := mt.Rows("accountPurgeJobs", document.AccountPurgeJob{ID: "intent", UserID: "u", Status: "completed"})
	for _, tc := range []struct {
		name    string
		replies []bson.D
		wantErr bool
	}{
		{"unavailable group", nil, true},
		{"read intent", []bson.D{expired, mt.Failure()}, true},
		{"create intent", []bson.D{expired, empty, mt.Failure()}, true},
		{"no returned intent", []bson.D{expired, empty, mt.Value(nil), loginRows(), empty}, false},
		{"already completed", []bson.D{expired, completed, loginRows(), empty}, false},
		{"lease failed", []bson.D{expired, pending, mt.Failure()}, true},
		{"queue failed", []bson.D{loginRows(), loginRows(), mt.Failure()}, true},
		{"read current profile", []bson.D{loginRows(), loginRows(), pending, mt.Failure()}, true},
		{"complete removed profile", []bson.D{loginRows(), loginRows(), pending, loginRows(), mt.Failure()}, true},
		{"resume lease failed", []bson.D{loginRows(), loginRows(), pending, expired, mt.Failure()}, true},
	} {
		t.Run(tc.name, func(t *testing.T) {
			f := mt.New(t, tc.replies...)
			purge := DeletedAccountPurge{}
			if tc.name == "unavailable group" {
				purge.Product = &purgeProduct{failAt: "scope"}
			}
			n, err := purge.process(t.Context(), deletionRun(f, now))
			if n != 0 || (err != nil) != tc.wantErr || len(f.Commands) != len(tc.replies) {
				t.Fatalf("purged %d, commands %d, error %v", n, len(f.Commands), err)
			}
			if len(f.Commands) > 0 && f.Commands[0].Lookup("filter", "deletedAtIso", "$lte").StringValue() != util.ISO(now.AddDate(0, 0, -30)) {
				t.Error("wrong default retention period")
			}
		})
	}
}
