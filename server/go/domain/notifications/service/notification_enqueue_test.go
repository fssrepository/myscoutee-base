package service

import (
	"context"
	"errors"
	"slices"
	"strings"
	"testing"

	accounts "github.com/fssrepository/myscoutee-base/server/go/domain/accounts/api"
	"github.com/fssrepository/myscoutee-base/server/go/domain/notifications/api"
	mt "github.com/fssrepository/myscoutee-base/server/go/internal/mongotest"
	"go.mongodb.org/mongo-driver/v2/bson"
	"go.mongodb.org/mongo-driver/v2/mongo"
)

func brandedOutbox(t *testing.T, a accounts.DeliveryAccounts, replies ...bson.D) (Outbox, *[]bson.Raw) {
	t.Helper()
	branding := notificationRows(bson.M{"branding": bson.M{"productName": "Demo", "logoUrl": "/logo", "revision": 2}})
	r, cmds := notificationFixture(t, append([]bson.D{branding}, replies...)...)
	return Outbox{Demo: true, Firebase: true, DB: r.DB, Routing: Routing{InboxAccounts: func(bool) accounts.DeliveryAccounts { return a }}}, cmds
}

func TestOutboxCollapsePreservesDeviceDecisionsAndRetry(t *testing.T) {
	const retry = "2026-03-04T10:00:00Z"
	existing := bson.M{"_id": "old", "recipientUserIds": bson.A{"first"}, "nextRetryAt": retry, "firebaseDeliveryRequested": true}
	a := &notificationAccounts{}
	for _, id := range []string{"first", "second"} {
		a.users = append(a.users, accounts.Recipient{UserID: id, HasDeliveryLocation: true, Devices: []accounts.Device{{DeviceID: "phone", Token: id, Enabled: true}}})
	}
	for _, tc := range []struct {
		name    string
		replies []bson.D
		want    string
	}{
		{"pending", []bson.D{notificationResult(bson.M{"_id": "old"})}, "old"},
		{"claimed", []bson.D{notificationResult(nil), notificationResult(bson.M{"_id": "new"})}, "new"},
		{"write failure", []bson.D{mt.Failure()}, ""},
	} {
		t.Run(tc.name, func(t *testing.T) {
			replies := append([]bson.D{notificationRows(existing)}, tc.replies...)
			o, c := brandedOutbox(t, a, append(replies, mt.Failure())...)
			o.Group = "g"
			got, err := o.Enqueue(t.Context(), api.NotificationIntent{Type: "alert", CreatedUser: "$actor", RecipientUserIDs: []string{"first", "second"}, Payload: map[string]string{"multicastThreshold": "4"}})
			if tc.want == "" {
				if err == nil || got != nil || len(*c) != 3 {
					t.Fatal(got, err, len(*c))
				}
				return
			}
			if err != nil || got == nil || got.ID != tc.want {
				t.Fatal(got, err)
			}
			if !strings.HasPrefix((*c)[1].Lookup("filter", "collapseKey").StringValue(), "g:alert:none:none:users:") {
				t.Fatal((*c)[1])
			}
			op := (*c)[2]
			if op.Lookup("query", "status").StringValue() != "pending" || op.Lookup("query", "_id").StringValue() != "old" {
				t.Fatal(op)
			}
			steps := op.Lookup("update").Array()
			set := steps.Index(0).Document().Lookup("$set").Document()
			additional := set.Lookup("firebaseDevices", "$mergeObjects").Array().Index(0).Document().Lookup("$literal").Document()
			if additional.Lookup("first").Type != 0 || additional.Lookup("second", "phone").StringValue() != digest("second") || set.Lookup("nextRetryAt").StringValue() != retry || set.Lookup("updatedUser", "$literal").StringValue() != "$actor" {
				t.Fatal(set)
			}
			if steps.Index(1).Document().Lookup("$set", "deliveryStrategy", "$cond").Array().Index(0).Document().Lookup("$gte").Array().Index(1).AsInt64() != 4 {
				t.Fatal(steps)
			}
			if tc.want == "new" && (*c)[3].Lookup("update", "$setOnInsert", "firebaseDevices", "first", "phone").StringValue() != digest("first") {
				t.Fatal((*c)[3])
			}
		})
	}
}

func TestOutboxTopicRouting(t *testing.T) {
	for _, tc := range []struct {
		scope, topic, stable string
		recipients           []string
		want                 string
	}{
		{"topic: news ", "ignored", "", nil, "topic"},
		{"", "platform-news", "", nil, "topic"},
		{"", "admin-news", "", nil, "topic"},
		{"", "global-news", "", nil, "topic"},
		{"", "news", "TRUE", []string{"a", "b"}, "topic"},
		{"", "news", "true", []string{"a"}, "direct"},
		{"", "news", "", nil, ""},
		{"topic: ", "", "", nil, ""},
		{"", "news", "false", []string{"a", "b"}, "multicast"},
	} {
		t.Run(tc.scope+tc.topic+tc.want, func(t *testing.T) {
			o, c := brandedOutbox(t, &notificationAccounts{}, notificationRows(), notificationResult(bson.M{"_id": "topic"}), notificationCount(0), notificationModified(1))
			got, err := o.Enqueue(t.Context(), api.NotificationIntent{Type: "news", RecipientScope: tc.scope, RecipientUserIDs: tc.recipients, IconURL: " /icon ", Payload: map[string]string{"topicName": tc.topic, "stableTopic": tc.stable, "topicThreshold": "2", "multicastThreshold": "2", " ": "drop", " badge ": " /custom "}})
			if err != nil {
				t.Fatal(err)
			}
			if tc.want == "" {
				if got != nil || len(*c) != 1 {
					t.Fatal(got, len(*c))
				}
				return
			}
			row := (*c)[2].Lookup("update", "$setOnInsert").Document()
			if got == nil || row.Lookup("deliveryStrategy").StringValue() != tc.want || row.Lookup("badgeUrl").StringValue() != "/custom" || row.Lookup("iconUrl").StringValue() != "/icon" || row.Lookup("payload", "").Type != 0 {
				t.Fatal(row)
			}
			if tc.want == "topic" {
				want := tc.topic
				if tc.scope != "" {
					want = "news"
				}
				if row.Lookup("topicName").StringValue() != want {
					t.Fatal(row)
				}
			} else if row.Lookup("topicName").Type != 0 {
				t.Fatal(row)
			}
		})
	}
}

func TestOutboxLegacyTopicCollapse(t *testing.T) {
	o, c := brandedOutbox(t, &notificationAccounts{}, notificationRows(bson.M{"_id": "old", "deliveryStrategy": "topic"}), notificationResult(bson.M{"_id": "old"}), mt.Failure())
	got, err := o.Enqueue(t.Context(), api.NotificationIntent{Type: "news", RecipientScope: "topic:news"})
	if err != nil || got == nil || got.ID != "old" {
		t.Fatal(got, err)
	}
	stages, err := (*c)[2].Lookup("update").Array().Values()
	if err != nil || len(stages) != 1 || stages[0].Document().Lookup("$set", "firebaseDevices").Type != 0 {
		t.Fatal(stages, err)
	}
}

func TestOutboxInsertRaceAndInboxCounters(t *testing.T) {
	duplicate := bson.D{{Key: "ok", Value: 0}, {Key: "code", Value: 11000}, {Key: "errmsg", Value: "duplicate key"}}
	inserted := append(notificationModified(1), bson.E{Key: "upserted", Value: bson.A{bson.M{"index": 0, "_id": "inbox"}}})
	for _, tc := range []struct {
		name            string
		aggregated      bool
		inbox           bson.D
		increment, fail bool
	}{
		{"new", false, inserted, true, false},
		{"unchanged", false, notificationModified(1), false, false},
		{"parallel insert", false, duplicate, false, false},
		{"insert failed", false, mt.Failure(), false, true},
		{"read", true, notificationResult(bson.M{"readAtIso": "yesterday"}), true, false},
		{"blocked", true, notificationResult(bson.M{"hiddenByBlock": true}), true, false},
		{"unread", true, notificationResult(bson.M{"_id": "inbox"}), false, false},
		{"aggregate failed", true, mt.Failure(), false, true},
	} {
		t.Run(tc.name, func(t *testing.T) {
			a := &notificationAccounts{}
			saved := bson.M{"_id": "persisted", "recipientUserIds": bson.A{"me"}}
			if tc.aggregated {
				saved["payload"] = bson.M{"notification_aggregation_key": " chat "}
			}
			o, c := brandedOutbox(t, a, duplicate, notificationRows(saved), notificationCount(1), notificationModified(1), tc.inbox)
			got, err := o.EnqueueOnce(t.Context(), "op", api.NotificationIntent{Type: "chat", RecipientUserIDs: []string{"me"}})
			if (err != nil) != tc.fail || (got == nil) != tc.fail || (len(a.deltas) == 1) != tc.increment || len(a.deltas) > 1 {
				t.Fatal(got, err, a.deltas)
			}
			if (*c)[2].Lookup("filter", "_id").StringValue() != "operation:"+digest("op") {
				t.Fatal((*c)[2])
			}
			write := (*c)[5]
			if tc.aggregated {
				if write.Lookup("query", "aggregationKey").StringValue() != "me:chat" || write.Lookup("update", "$inc", "revision").AsInt64() != 1 {
					t.Fatal(write)
				}
			} else if write.Lookup("updates").Array().Index(0).Document().Lookup("q", "syncKey").StringValue() != "persisted:me" {
				t.Fatal(write)
			}
		})
	}
}

func TestOutboxStopsBeforeDurableReceipt(t *testing.T) {
	fail := errors.New("unavailable")
	i := api.NotificationIntent{Type: "notice", RecipientUserIDs: []string{"me"}}
	a := &notificationAccounts{users: []accounts.Recipient{{UserID: "me", WorkspaceGroupID: "s"}}}
	o, c := brandedOutbox(t, a)
	for _, empty := range []api.NotificationIntent{{Type: " "}, {Type: "notice"}} {
		if got, err := o.EnqueueOnce(t.Context(), "op", empty); err != nil || got != nil {
			t.Fatal(got, err)
		}
	}
	a.err = fail
	if _, err := o.Enqueue(t.Context(), i); !errors.Is(err, fail) {
		t.Fatal(err)
	}
	a.err = nil
	o.Routing.Workspaces = func(context.Context, *mongo.Database, []string) (map[string]Workspace, error) { return nil, fail }
	if _, err := o.Enqueue(t.Context(), i); !errors.Is(err, fail) || len(*c) != 0 {
		t.Fatal(err, len(*c))
	}
	o.Routing.Workspaces = nil
	o.Routing.Parameters = func(context.Context, *mongo.Database, *string) (bson.M, error) { return nil, fail }
	if _, err := o.Enqueue(t.Context(), i); !errors.Is(err, fail) || len(*c) != 1 {
		t.Fatal(err, len(*c))
	}
	for _, replies := range [][]bson.D{{mt.Failure()}, {notificationRows(), mt.Failure()}, {notificationRows(), notificationRows(), mt.Failure()}} {
		r, cmds := notificationFixture(t, replies...)
		o.DB = r.DB
		o.Routing.Parameters = nil
		if got, err := o.Enqueue(t.Context(), i); err == nil || got != nil || len(*cmds) != len(replies) {
			t.Fatal(got, err, len(*cmds))
		}
	}
}

func TestOutboxKeepsCompleteBrandingWithoutDeploymentLookup(t *testing.T) {
	for _, tc := range []struct {
		name                  string
		saved                 map[string]string
		title, logo, revision string
	}{
		{"scheduled", map[string]string{"productName": " Saved ", "productLogoUrl": " /saved ", "productBrandingRevision": "7"}, "Saved", "/saved", "7"},
		{"legacy", map[string]string{"product_name": "Earlier", "product_logo_url": "/old", "product_branding_revision": "0"}, "Earlier", "/old", "0"},
		{"cleared logo", map[string]string{"productName": "Configured", "productLogoUrl": "", "productBrandingRevision": "9", "icon": "/assets/logo/heart.webp", "badge": "/assets/logo/heart.png"}, "Configured", "", "9"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			box, cmds := brandedOutbox(t, &notificationAccounts{})
			got, err := box.payload(t.Context(), api.NotificationIntent{Type: "scheduled-template", Payload: tc.saved})
			if err != nil || len(*cmds) != 0 || got["title"] != tc.title || got["productName"] != tc.title || got["productBrandingRevision"] != tc.revision {
				t.Fatalf("lookup count %d, payload %v, error %v", len(*cmds), got, err)
			}
			if logo, ok := got["productLogoUrl"]; !ok || logo != tc.logo {
				t.Fatal("missing saved logo", got)
			}
			for _, key := range []string{"icon", "badge"} {
				if value, ok := got[key]; ok != (tc.logo != "") || value != tc.logo {
					t.Fatal("incorrect application icon", got)
				}
			}
		})
	}
}

func TestOutboxResolvesIncompleteBrandingOnce(t *testing.T) {
	for _, payload := range []map[string]string{
		{"productName": "Old", "productBrandingRevision": "1"},
		{"productLogoUrl": "/old", "productBrandingRevision": "1"},
		{"productName": "Old", "productLogoUrl": "/old"},
		{"productName": "Old", "productLogoUrl": "/old", "productBrandingRevision": "-1"},
		{"productName": "Old", "productLogoUrl": "/old", "productBrandingRevision": "9223372036854775808"},
	} {
		box, cmds := brandedOutbox(t, &notificationAccounts{})
		got, err := box.payload(t.Context(), api.NotificationIntent{Type: "alert", Payload: payload, IconURL: "/custom"})
		if err != nil || len(*cmds) != 1 || got["productName"] != "Demo" || got["productLogoUrl"] != "/logo" || got["productBrandingRevision"] != "2" || got["icon"] != "/custom" || got["badge"] != "/logo" {
			t.Fatal(got, err, len(*cmds))
		}
	}
}

func TestWorkspaceProfilesLoadOnlyMissingAccountsOnce(t *testing.T) {
	for _, fail := range []bool{false, true} {
		account := &notificationAccounts{users: []accounts.Recipient{{UserID: "parent", HasDeliveryLocation: true, Devices: []accounts.Device{{DeviceID: "phone", Token: "device", Enabled: true}}}}}
		if fail {
			account.err = errors.New("account lookup failed")
		}
		box, cmds := brandedOutbox(t, account, notificationResult(bson.M{"_id": "saved"}), notificationCount(1), notificationModified(1))
		profiles := map[string]accounts.Recipient{"first": {AccountUserID: "parent", WorkspaceGroupID: "group"}, "second": {AccountUserID: "parent", WorkspaceGroupID: "group"}}
		receipt, err := box.enqueue(t.Context(), "operation", api.NotificationIntent{Type: "alert"}, []string{"first", "second"}, profiles, nil)
		if len(account.lookups) != 1 || !slices.Equal(account.lookups[0], []string{"parent"}) {
			t.Fatal(account.lookups)
		}
		if fail {
			if !errors.Is(err, account.err) || receipt != nil || len(*cmds) != 1 {
				t.Fatal(receipt, err, len(*cmds))
			}
			continue
		}
		if err != nil || receipt == nil || receipt.ID != "saved" {
			t.Fatal(receipt, err)
		}
		row := (*cmds)[1].Lookup("update", "$setOnInsert").Document()
		ids, err := row.Lookup("recipientUserIds").Array().Values()
		if err != nil || len(ids) != 1 || ids[0].StringValue() != "parent" || row.Lookup("firebaseDevices", "parent", "phone").StringValue() != digest("device") {
			t.Fatal(row, err)
		}
	}
}

func TestMaterializeStopsOnUnreadCounterFailure(t *testing.T) {
	failed := errors.New("counter unavailable")
	a := &notificationAccounts{err: failed}
	f := mt.New(t, mt.Value(nil))
	box := Outbox{DB: f.DB, Routing: Routing{InboxAccounts: func(bool) accounts.DeliveryAccounts { return a }}}
	item := &pushItem{RecipientUserIDs: []string{"me", "next"}, Payload: map[string]string{"notification_aggregation_key": "group"}}
	if err := box.materialize(t.Context(), item, "now"); !errors.Is(err, failed) || len(f.Commands) != 1 || len(a.deltas) != 1 || a.deltas[0] != 1 {
		t.Fatal(err, a.deltas, len(f.Commands))
	}
}

func TestOutboxSeparatesWorkspaceAndDefaultGroupReceipts(t *testing.T) {
	a := &notificationAccounts{users: []accounts.Recipient{{UserID: "one", WorkspaceGroupID: "space"}, {UserID: "two"}}}
	intent := api.NotificationIntent{Type: "alert", CreatedUser: "one", RecipientUserIDs: []string{"one", "two"}, ClickURL: "%zz"}
	resolve := func(_ context.Context, _ *mongo.Database, ids []string) (map[string]Workspace, error) {
		if !slices.Equal(ids, []string{"space"}) {
			t.Fatal(ids)
		}
		return map[string]Workspace{"space": {BaseID: "group"}}, nil
	}
	f := mt.New(t, notificationRows(), mt.Value(bson.M{"_id": "first"}), mt.Failure(), notificationRows(), mt.Value(bson.M{"_id": "second"}), mt.Failure())
	box := Outbox{Demo: true, DB: f.DB, Routing: Routing{InboxAccounts: func(bool) accounts.DeliveryAccounts { return a }, Workspaces: resolve}}
	receipt, err := box.EnqueueOnce(t.Context(), "op", intent)
	if err != nil || receipt.ID != "first" || len(f.Commands) != 6 || !slices.Equal(a.lookups[0], intent.RecipientUserIDs) {
		t.Fatal(receipt, err)
	}
	for idx, op := range map[int]string{1: "group:op", 4: "op"} {
		cmd := f.Commands[idx]
		if cmd.Lookup("query", "_id").StringValue() != "operation:"+digest(op) || cmd.Lookup("update", "$setOnInsert", "clickUrl").StringValue() != "%zz" {
			t.Fatal(cmd)
		}
	}
	intent.RecipientUserIDs = nil
	if saved, err := box.EnqueueOnce(t.Context(), "op", intent); err != nil || saved != nil || len(a.lookups[1]) != 0 || len(f.Commands) != 6 {
		t.Fatal(saved, err)
	}
}

func TestLocalOutboxUsesProfileAndCounterForTheRecipient(t *testing.T) {
	f := mt.New(t, notificationRows(bson.M{"userId": "me"}), mt.Value(nil), mt.Written(1))
	box := Outbox{DB: f.DB}
	if got, err := box.recipients(t.Context(), []string{"me"}); err != nil || got["me"].UserID != "me" {
		t.Fatal(got, err)
	}
	item := &pushItem{RecipientUserIDs: []string{"me"}, Payload: map[string]string{"notification_aggregation_key": "group"}}
	if err := box.materialize(t.Context(), item, "now"); err != nil || f.Commands[2].Lookup("updates", "0", "u", "$inc", "activities.notifications").AsInt64() != 1 {
		t.Fatal(err)
	}
}

func TestDeviceSnapshotRespectsProviderAvailability(t *testing.T) {
	u := accounts.Recipient{HasDeliveryLocation: true, Devices: []accounts.Device{
		{DeviceID: "h", Token: "hms:phone", Enabled: true}, {DeviceID: "w", Token: "web", Enabled: true}, {Token: "unknown", Enabled: true}, {DeviceID: "empty", Enabled: true},
	}}
	devices := deliveryDevices(u, false, true)
	if len(devices) != 1 || devices["h"] != digest("hms:phone") {
		t.Fatal(devices)
	}
}
