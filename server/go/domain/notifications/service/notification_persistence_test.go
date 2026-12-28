package service

import (
	"context"
	"errors"
	"slices"
	"testing"
	"time"

	store "github.com/fssrepository/myscoutee-base/server/go/common/mongo"
	accounts "github.com/fssrepository/myscoutee-base/server/go/domain/accounts/api"
	"github.com/fssrepository/myscoutee-base/server/go/domain/notifications/api"
	"go.mongodb.org/mongo-driver/v2/bson"
	"go.mongodb.org/mongo-driver/v2/mongo"
)

type notificationAccounts struct {
	accounts.DeliveryAccounts
	muted  bool
	deltas []int32
	users  []accounts.Recipient
	err    error
}

func (a *notificationAccounts) Recipients(context.Context, []string) ([]accounts.Recipient, error) {
	return a.users, a.err
}
func (a *notificationAccounts) Senders(context.Context, []string) ([]accounts.Sender, error) {
	return []accounts.Sender{{UserID: "sender", Name: "Member", AvatarURL: "/image"}}, a.err
}
func (a *notificationAccounts) Muted(context.Context, string) (bool, error) { return a.muted, a.err }
func (a *notificationAccounts) SetMuted(_ context.Context, _ string, muted bool) error {
	a.muted = muted
	return a.err
}
func (a *notificationAccounts) IncrementUnreadCounter(_ context.Context, user string, delta int32) error {
	if user != "me" {
		return errors.New("wrong counter owner")
	}
	a.deltas = append(a.deltas, delta)
	return a.err
}

func notificationCount(n int64) bson.D { return notificationRows(bson.M{"n": n}) }
func notificationModified(n int) bson.D {
	return bson.D{{Key: "ok", Value: 1}, {Key: "n", Value: n}, {Key: "nModified", Value: n}}
}

func TestInboxCursorAndSenderProjection(t *testing.T) {
	first := bson.M{"_id": "n2", "recipientUserId": "me", "createdDate": "2026-03-01T10:00:00Z", "senderUserId": "sender", "payload": bson.M{"senderName": "old"}}
	last := bson.M{"_id": "n1", "recipientUserId": "me", "createdDate": "2026-03-01T10:00:00Z"}
	r, cmds := notificationFixture(t, notificationCount(2), notificationCount(1), notificationRows(first, last), notificationCount(2), notificationCount(1), notificationRows(last))
	inbox := Inbox{DB: r.DB, Recipient: "me", Accounts: &notificationAccounts{}}
	if got, err := inbox.SetMuted(t.Context(), true); err != nil || got["muted"] != true {
		t.Fatal(got, err)
	}
	w := Window{Bucket: "all", Limit: new(1)}
	page, err := inbox.Page(t.Context(), w, "")
	if err != nil || page["muted"] != true || page["total"] != int64(2) || page["unreadCount"] != int64(1) {
		t.Fatal(page, err)
	}
	records := page["records"].([]bson.M)
	if len(records) != 1 || records[0]["senderName"] != "Member" || records[0]["senderAvatarUrl"] != "/image" || records[0]["revision"] != int64(1) {
		t.Fatal(records)
	}
	cursor := page["nextCursor"].(string)
	if _, err := inbox.Page(t.Context(), Window{Bucket: "new"}, cursor); !errors.Is(err, ErrWindow) {
		t.Error("wrong bucket accepted", err)
	}
	page, err = inbox.Page(t.Context(), w, cursor)
	if err != nil || page["nextCursor"] != nil || page["records"].([]bson.M)[0]["id"] != store.MongoID("n1") {
		t.Fatal(page, err)
	}
	filter := (*cmds)[5].Lookup("filter").Document()
	if filter.Lookup("hiddenByBlock", "$ne").Boolean() != true || filter.Lookup("recipientUserId").StringValue() != "me" || filter.Lookup("$or").Array().Index(1).Document().Lookup("_id", "$lt").StringValue() != "n2" {
		t.Fatal(filter)
	}
}

func TestInboxSyncDiffersByRevisionReadStateAndGroup(t *testing.T) {
	saved := func(id, group string, version int64) bson.M {
		return bson.M{"_id": id, "revision": version, "payload": bson.M{"workspaceGroupId": group}}
	}
	edited := saved("edited", "g", 2)
	read := saved("read", "g", 1)
	read["readAtIso"] = "2026-03-01T10:00:00Z"
	r, _ := notificationFixture(t, notificationRows(edited, read, saved("other", "h", 3), saved("same", "g", 1)), notificationRows(edited, saved("new", "g", 1)), notificationCount(3), notificationCount(3))
	i := Inbox{DB: r.DB, Recipient: "me"}
	w := Window{Workspace: "g", Known: []KnownItem{{"edited", 1}, {"same", 1}, {"removed", 1}, {"other", 1}, {"read", 1}, {"edited", 1}, {"", 1}}}
	result, err := i.Sync(t.Context(), w)
	if err != nil {
		t.Fatal(err)
	}
	if !slices.Equal(result["removedIds"].([]store.MongoID), []store.MongoID{"removed", "other", "read"}) {
		t.Fatal(result)
	}
	out := result["upserts"].([]bson.M)
	if len(out) != 2 || out[0]["id"] != store.MongoID("edited") || out[0]["revision"] != int64(2) || out[1]["id"] != store.MongoID("new") {
		t.Fatal(out)
	}
	w.Known = slices.Repeat([]KnownItem{{"key", 1}}, 501)
	if _, err := i.Sync(t.Context(), w); !errors.Is(err, ErrWindow) {
		t.Fatal(err)
	}
}

func TestInboxAcknowledgmentsAreIdempotentAndScoped(t *testing.T) {
	read := bson.M{"_id": "n", "recipientUserId": "me", "sourceType": "community", "payload": bson.M{"communityAttention": "members"}, "readAtIso": "2026-03-01T10:00:00Z"}
	r, commands := notificationFixture(t, notificationResult(read), notificationCount(4), notificationResult(nil), notificationRows(read), notificationCount(4),
		notificationModified(2), notificationModified(0), notificationModified(1))
	a := &notificationAccounts{}
	i := Inbox{DB: r.DB, Recipient: "me", Community: true, Accounts: a}
	for _, delta := range []int{-1, 0} {
		got, err := i.Read(t.Context(), "n")
		if err != nil || got["communityActivityDelta"] != delta || got["unreadCount"] != int64(4) {
			t.Fatal(got, err)
		}
	}
	for _, ids := range [][]string{{}, {"m1", "m2"}, nil} {
		if err := i.MarkChatRead(t.Context(), "chat", ids); err != nil {
			t.Fatal(err)
		}
	}
	if err := i.MarkEventInvitationResolved(t.Context(), "e"); err != nil {
		t.Fatal(err)
	}
	if !slices.Equal(a.deltas, []int32{-1, -2, -1}) {
		t.Fatal(a.deltas)
	}
	for index, kind := range []string{"chat-message", "chat-message", "event-invite"} {
		update := (*commands)[5+index].Lookup("updates").Array().Index(0).Document()
		filter := update.Lookup("q").Document()
		if filter.Lookup("kind").StringValue() != kind || filter.Lookup("recipientUserId").StringValue() != "me" || filter.Lookup("readAtIso").Type != bson.TypeNull || (filter.Lookup("payload.messageId").Type != 0) != (index == 0) {
			t.Fatal(filter)
		}
	}
}

func TestOutboxResolvesWorkspaceBeforeParentAndSnapshotsPayload(t *testing.T) {
	branding := notificationRows(bson.M{"branding": bson.M{"productName": "Demo", "logoUrl": "/logo", "revision": 2}})
	receipt := notificationResult(bson.M{"_id": "saved", "syncKey": "stable", "recipientUserIds": bson.A{"me"}, "notificationType": "chat-message", "payload": bson.M{"notification_aggregation_key": "chat"}})
	r, commands := notificationFixture(t, branding, receipt, notificationCount(1), notificationModified(1), notificationResult(nil))
	profiles := &notificationAccounts{users: []accounts.Recipient{{UserID: "child", AccountUserID: "me", WorkspaceGroupID: "space"}, {UserID: "me"}}}
	o := Outbox{Demo: true, DB: r.DB, Routing: Routing{
		InboxAccounts: func(bool) accounts.DeliveryAccounts { return profiles },
		Workspaces: func(_ context.Context, _ *mongo.Database, ids []string) (map[string]Workspace, error) {
			if !slices.Equal(ids, []string{"space"}) {
				t.Fatal(ids)
			}
			return map[string]Workspace{"space": {BaseID: "base", Name: "Workspace"}}, nil
		},
		Parameters: func(_ context.Context, _ *mongo.Database, group *string) (bson.M, error) {
			if group == nil || *group != "base" {
				t.Fatal("lost workspace")
			}
			return bson.M{"multicastThreshold": int64(5)}, nil
		},
	}}
	intent := api.NotificationIntent{Type: "chat-message", RecipientUserIDs: []string{"child", "child"}, ClickURL: "/game?chat=1", IconURL: "/assets/logo/heart.png", Payload: map[string]string{"notification_title_key": "custom", "multicastThreshold": "1"}}
	result, err := o.EnqueueOnce(t.Context(), "operation", intent)
	if err != nil || result == nil || result.ID != "saved" || !slices.Equal(profiles.deltas, []int32{1}) {
		t.Fatal(result, profiles.deltas, err)
	}
	insert := (*commands)[1]
	if insert.Lookup("query", "_id").StringValue() != "operation:"+digest("base:operation") {
		t.Fatal("incorrect operation scope")
	}
	row := insert.Lookup("update", "$setOnInsert").Document()
	if row.Lookup("baseGroupId").StringValue() != "base" || row.Lookup("deliveryStrategy").StringValue() != "multicast" || row.Lookup("recipientUserIds").Array().Index(0).StringValue() != "me" {
		t.Fatal(row)
	}
	payload := row.Lookup("payload").Document()
	for k, v := range map[string]string{"workspaceGroupId": "space", "workspaceGroupName": "Workspace", "notification_title_key": "custom", "notification_message_key": "notification.kind.chat-message.message", "url": "/game?chat=1&workspaceGroupId=space", "icon": "/logo", "productName": "Demo"} {
		if payload.Lookup(k).StringValue() != v {
			t.Errorf("%s %s", k, payload.Lookup(k))
		}
	}
	if intent.Payload["workspaceGroupId"] != "" || intent.RecipientUserIDs[0] != "child" {
		t.Fatal("mutated caller input")
	}
}

func TestWorkerDeliveryRetryBudgetAndLease(t *testing.T) {
	for _, tc := range []struct {
		name    string
		attempt int32
		send    bool
		want    string
	}{{"no push", 0, false, "sent"}, {"retry", 1, true, "pending"}, {"give up", 2, true, "failed"}} {
		t.Run(tc.name, func(t *testing.T) {
			r, commands := notificationFixture(t, notificationModified(1))
			w := outboxWorker{registry: r, enabled: func() bool { return true }, chunk: 2, routing: Routing{InboxAccounts: func(bool) accounts.DeliveryAccounts {
				return &notificationAccounts{err: errors.New("private upstream error")}
			}}}
			item := &pushItem{ID: "row", LockedUntil: "lease", RetryCount: &tc.attempt, FirebaseDeliveryRequested: &tc.send, FirebaseDevices: map[string]map[string]string{"me": {"phone": "hash"}}, PendingCounterTracked: new(true)}
			if err := w.process(t.Context(), item, pushPolicy{retries: 3, backoff: time.Minute}); err != nil {
				t.Fatal(err)
			}
			cmd := (*commands)[0].Lookup("updates").Array().Index(0).Document()
			fields := cmd.Lookup("u", "$set").Document()
			if cmd.Lookup("q", "lockedUntil").StringValue() != "lease" || fields.Lookup("status").StringValue() != tc.want || fields.Lookup("pendingCounterTracked").Boolean() != (tc.want == "pending") {
				t.Fatal(cmd)
			}
			if tc.send && fields.Lookup("lastError").StringValue() != "Push delivery failed." {
				t.Fatal("private details persisted")
			}
		})
	}
}

func TestOutboxPolicyAndEarliestDue(t *testing.T) {
	now := time.Date(2026, 1, 1, 6, 0, 0, 0, time.UTC)
	later := notificationRows(bson.M{"due": now.Add(4 * time.Hour)})
	past := notificationRows(bson.M{"due": now.Add(-time.Hour)})
	r, _ := notificationFixture(t, later, past, past, later, notificationModified(0))
	t.Setenv("NOTIFICATIONS_OUTBOX_BATCH_SIZE", "800")
	t.Setenv("NOTIFICATIONS_OUTBOX_LEASE_MS", "10")
	w := outboxWorker{registry: r, enabled: func() bool { return true }, routing: Routing{Parameters: func(context.Context, *mongo.Database, *string) (bson.M, error) {
		return bson.M{"maxWorkers": int32(3), "maxRetries": int64(2), "firebaseWindowStartHour": float64(8), "firebaseWindowEndHour": int32(22), "initialBackoffSeconds": int64(5)}, nil
	}}}
	p, err := w.policy(t.Context())
	if err != nil || p.workers != 3 || p.retries != 2 || p.lease != time.Second || p.batch != 500 || p.backoff != 5*time.Second {
		t.Fatal(p, err)
	}
	for _, expected := range []time.Time{now.Add(2 * time.Hour), now.Add(5 * time.Second)} {
		at, err := w.next(t.Context(), p, now)
		if err != nil || !at.Equal(expected) {
			t.Fatal(at, err)
		}
	}
	if err := w.checkpoint(t.Context(), &pushItem{ID: "n"}, []string{"device"}, 1, 0); err == nil {
		t.Fatal("checkpoint accepted after lease expiry")
	}
}

func TestOutboxFiltersBothBlockDirectionsBeforeDelivery(t *testing.T) {
	profiles := &notificationAccounts{users: []accounts.Recipient{
		{UserID: "a", BlockedUserIDs: []string{"b"}}, {UserID: "b"}, {UserID: "c", BlockedUserIDs: []string{"a"}},
	}}
	box := Outbox{Routing: Routing{InboxAccounts: func(bool) accounts.DeliveryAccounts { return profiles }}}
	_, allowed, err := box.deliveryProfiles(t.Context(), []string{"b", "c", "unrelated"}, "a")
	if err != nil || !slices.Equal(allowed, []string{"unrelated"}) {
		t.Fatal(allowed, err)
	}
	got, err := box.Enqueue(t.Context(), api.NotificationIntent{Type: "event-invite", CreatedUser: "a", RecipientUserIDs: []string{"b", "c"}})
	if err != nil || got != nil {
		t.Fatal(got, err)
	}
}

func TestInboxSenderVisibilityRecountsUnreadWithoutMarkingRead(t *testing.T) {
	r, cmds := notificationFixture(t, notificationModified(2), notificationCount(3), notificationModified(1))
	inbox := Inbox{DB: r.DB, Recipient: "me"}
	if err := inbox.SetSenderHidden(t.Context(), "peer", true); err != nil {
		t.Fatal(err)
	}
	change := (*cmds)[0].Lookup("updates", "0").Document()
	if change.Lookup("q", "recipientUserId").StringValue() != "me" || change.Lookup("q", "senderUserId").StringValue() != "peer" ||
		!change.Lookup("u", "$set", "hiddenByBlock").Boolean() || change.Lookup("u", "$set", "readAtIso").Type != 0 ||
		(*cmds)[2].Lookup("updates", "0", "u", "$set", "activities.notifications").AsInt64() != 3 {
		t.Fatal(*cmds)
	}
}
