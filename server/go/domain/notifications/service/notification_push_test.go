package service

import (
	"context"
	"errors"
	"maps"
	"slices"
	"testing"
	"time"

	"github.com/fssrepository/myscoutee-base/server/go/common/redis"
	accounts "github.com/fssrepository/myscoutee-base/server/go/domain/accounts/api"
	push "github.com/fssrepository/myscoutee-base/server/go/domain/platform/api"
	mt "github.com/fssrepository/myscoutee-base/server/go/internal/mongotest"
	"go.mongodb.org/mongo-driver/v2/bson"
)

type pushRecorder struct {
	topics    []push.PushMessage
	direct    [][]push.PushMessage
	multicast []push.PushMulticast
	result    push.FirebaseBatchSendResult
	err       error
}

func (p *pushRecorder) Send(_ context.Context, m push.PushMessage) error {
	p.topics = append(p.topics, m)
	return p.err
}
func (p *pushRecorder) SendAll(_ context.Context, m []push.PushMessage) (push.FirebaseBatchSendResult, error) {
	p.direct = append(p.direct, m)
	return p.result, p.err
}
func (p *pushRecorder) SendMulticast(_ context.Context, m push.PushMulticast) (push.FirebaseBatchSendResult, error) {
	p.multicast = append(p.multicast, m)
	return p.result, p.err
}
func pushFixture(t *testing.T, tokens []string, replies ...bson.D) (outboxWorker, *pushItem, *pushRecorder, *[]bson.Raw) {
	t.Helper()
	r, c := notificationFixture(t, replies...)
	a := accounts.Recipient{UserID: "me", HasDeliveryLocation: true}
	for _, token := range tokens {
		a.Devices = append(a.Devices, accounts.Device{DeviceID: token, Token: token, Enabled: true})
	}
	p := &pushRecorder{}
	w := outboxWorker{registry: r, chunk: 500, enabled: func() bool { return true }, messaging: func(context.Context, bool) (pushClient, error) { return p, nil }}
	w.routing.InboxAccounts = func(bool) accounts.DeliveryAccounts { return &notificationAccounts{users: []accounts.Recipient{a}} }
	i := &pushItem{ID: "row", LockedUntil: "lease", Title: "Test", DeliveryStrategy: "direct", FirebaseDeliveryRequested: new(true), FirebaseDevices: map[string]map[string]string{"me": deliveryDevicesForTest(a)}}
	return w, i, p, c
}
func deliveryDevicesForTest(a accounts.Recipient) map[string]string {
	hashes := map[string]string{}
	for _, d := range a.Devices {
		hashes[d.DeviceID] = digest(d.Token)
	}
	return hashes
}

func TestFirebaseRetrySkipsConfirmedPrefix(t *testing.T) {
	for _, strategy := range []string{"direct", "multicast"} {
		t.Run(strategy, func(t *testing.T) {
			const first = "accepted"
			saved := notificationRows(bson.M{"completedPushHashes": bson.A{digest(first)}})
			w, i, p, c := pushFixture(t, []string{first, "retry", "later"}, notificationModified(1), saved)
			i.DeliveryStrategy = strategy
			p.err = errors.New("connection lost on second request")
			p.result = push.FirebaseBatchSendResult{SuccessCount: 1, Responses: []push.FirebaseTokenSendResult{{Successful: true}}}
			success, failed, err := w.deliver(t.Context(), i)
			if !errors.Is(err, p.err) || success != 1 || failed != 0 || len(*c) != 1 {
				t.Fatalf("outcome %d/%d, checkpoints %d, error %v", success, failed, len(*c), err)
			}
			update := (*c)[0].Lookup("updates").Array().Index(0).Document()
			hashes, e := update.Lookup("u", "$addToSet", "completedPushHashes", "$each").Array().Values()
			if e != nil || len(hashes) != 1 || hashes[0].StringValue() != digest(first) || update.Lookup("u", "$set", "tokenSuccessCount").AsInt64() != 1 || update.Lookup("q", "lockedUntil").StringValue() != "lease" {
				t.Fatal(update, e)
			}
			i.TokenSuccessCount = &success
			p.err = nil
			p.result = push.FirebaseBatchSendResult{SuccessCount: 2, Responses: []push.FirebaseTokenSendResult{{Successful: true}, {Successful: true}}}
			success, failed, err = w.deliver(t.Context(), i)
			if err != nil || success != 3 || failed != 0 || len(*c) != 2 {
				t.Fatal(success, failed, err)
			}
			if strategy == "direct" {
				batch := p.direct[1]
				if len(batch) != 2 || batch[0].Token != "retry" || batch[1].Token != "later" || batch[0].WebPush.Title != i.Title {
					t.Fatal(batch)
				}
			} else if !slices.Equal(p.multicast[1].Tokens, []string{"retry", "later"}) {
				t.Fatal(p.multicast)
			}
		})
	}
}

func TestFirebaseCleanupOnlyRemovesInvalidTokens(t *testing.T) {
	for _, cleanupErr := range []error{nil, errors.New("cleanup failed")} {
		w, i, p, _ := pushFixture(t, []string{"ios:ok", "ios:gone", "ios:invalid", "ios:other", "ios:ok"})
		w.registry.Redis = redis.New("127.0.0.1:0")
		if err := w.registry.Redis.Close(); err != nil {
			t.Fatal(err)
		}
		p.result = push.FirebaseBatchSendResult{SuccessCount: 1, FailureCount: 3, Responses: []push.FirebaseTokenSendResult{
			{Successful: true}, {ErrorCode: "UNREGISTERED"}, {ErrorCode: "INVALID_ARGUMENT"}, {ErrorCode: "OTHER"},
		}}
		called := false
		w.removeInvalid = func(_ context.Context, users []string, invalid map[string]bool) (int, int, error) {
			called = true
			if !slices.Equal(users, []string{"me"}) || !maps.Equal(invalid, map[string]bool{"ios:gone": true, "ios:invalid": true}) {
				t.Fatal(users, invalid)
			}
			return 2, 1, cleanupErr
		}
		success, failed, err := w.deliver(t.Context(), i)
		if !called || !errors.Is(err, cleanupErr) || len(p.multicast) != 1 || len(p.multicast[0].Tokens) != 4 || len(p.direct) != 0 {
			t.Fatal(p, err)
		}
		if err == nil && (success != 1 || failed != 3) {
			t.Fatal(success, failed)
		}
	}
}

func TestWorkerTopicAndUnavailableProvider(t *testing.T) {
	w, i, p, c := pushFixture(t, []string{"token"})
	i.DeliveryStrategy = "topic"
	i.TopicName = " admin-feed "
	n, f, err := w.deliver(t.Context(), i)
	if err != nil || n != 1 || f != 0 || len(p.topics) != 1 || p.topics[0].Topic != "admin-feed" || p.topics[0].Token != "" || p.topics[0].WebPush.Title != i.Title {
		t.Fatal(p, err)
	}
	unavailable := errors.New("unavailable")
	w.messaging = func(context.Context, bool) (pushClient, error) { return nil, unavailable }
	for _, strategy := range []string{"topic", "direct"} {
		i.DeliveryStrategy = strategy
		if n, f, err := w.deliver(t.Context(), i); !errors.Is(err, unavailable) || n != 0 || f != 0 || len(*c) != 0 {
			t.Fatal(n, f, err)
		}
	}
}

func TestSendDueSkipsLostClaimsAndPropagatesWriteFailures(t *testing.T) {
	candidates := notificationRows(bson.M{}, bson.M{"_id": "lost"}, bson.M{"_id": "selected"})
	claimed := notificationResult(bson.M{"_id": "selected", "firebaseDeliveryRequested": false})
	for _, tc := range []struct {
		name    string
		replies []bson.D
		count   int
		fail    bool
	}{
		{"find failed", []bson.D{mt.Failure()}, 0, true},
		{"claim failed", []bson.D{candidates, notificationResult(nil), mt.Failure()}, 0, true},
		{"finish failed", []bson.D{candidates, notificationResult(nil), claimed, mt.Failure()}, 1, true},
		{"sent", []bson.D{candidates, notificationResult(nil), claimed, notificationModified(1)}, 1, false},
	} {
		t.Run(tc.name, func(t *testing.T) {
			w, _, _, c := pushFixture(t, nil, tc.replies...)
			n, err := w.sendDue(t.Context(), w.pending(), pushPolicy{batch: 8, workers: 1, lease: time.Minute}, time.Now())
			if n != tc.count || (err != nil) != tc.fail || len(*c) != len(tc.replies) {
				t.Fatal(n, err, len(*c))
			}
			if n > 0 && ((*c)[2].Lookup("query", "_id").StringValue() != "selected" || (*c)[2].Lookup("update", "$set", "status").StringValue() != "running") {
				t.Fatal((*c)[2])
			}
		})
	}
}

func TestEmptyOrStaleRegistrationsDoNotReachPushProviders(t *testing.T) {
	w, item, _, commands := pushFixture(t, nil)
	if groups, err := w.registrations(t.Context(), item, nil, true); err != nil || len(groups[0])+len(groups[1])+len(groups[2]) != 0 || len(*commands) != 0 {
		t.Fatal(groups, err)
	}
	profile := accounts.Recipient{UserID: "me", HasDeliveryLocation: true, Devices: []accounts.Device{
		{DeviceID: "web", Token: "valid", Enabled: true}, {DeviceID: "other", Token: "valid", Enabled: true}, {DeviceID: "apple", Token: "ios:iphone", Enabled: true}, {DeviceID: "huawei", Token: "hms:device", Enabled: true},
	}}
	profiles := map[string]accounts.Recipient{"me": profile}
	legacy := pushDestinations(&pushItem{}, []string{"me"}, profiles, nil)
	if !slices.Equal(legacy[0], []string{"valid"}) || len(legacy[1])+len(legacy[2]) != 0 {
		t.Fatal(legacy)
	}
	item.FirebaseDevices["me"] = deliveryDevicesForTest(profile)
	item.FirebaseDevices["me"]["apple"] = digest("ios:previous")
	groups := pushDestinations(item, []string{"me"}, profiles, map[string]bool{digest("valid"): true})
	if len(groups[0])+len(groups[2]) != 0 || !slices.Equal(groups[1], []string{"hms:device"}) {
		t.Fatal(groups)
	}
}

func TestLegacyChatAndEmptyTopicUseDirectDelivery(t *testing.T) {
	w, item, p, _ := pushFixture(t, []string{"token"})
	item.FirebaseDeliveryRequested = nil
	item.NotificationType = "chat-message"
	item.RecipientUserIDs = []string{"me"}
	w.connected = func(bool, string, string) bool { t.Fatal("connection checked without chat"); return true }
	if _, _, err := w.deliver(t.Context(), item); err != nil || len(p.direct) != 1 {
		t.Fatal(p, err)
	}
	w.connected = nil
	item.EntityID = "room"
	item.DeliveryStrategy = "topic"
	item.TopicName = " "
	p.result.Responses = []push.FirebaseTokenSendResult{{Successful: true}, {ErrorCode: "UNREGISTERED"}}
	if _, _, err := w.deliver(t.Context(), item); err != nil || len(p.multicast) != 1 || len(p.topics) != 0 {
		t.Fatal(p, err)
	}
}

func TestFirstPushFailureSchedulesInitialBackoff(t *testing.T) {
	w, item, p, commands := pushFixture(t, []string{"token"}, mt.Written(1))
	p.err = errors.New("offline")
	if err := w.process(t.Context(), item, pushPolicy{retries: 2, backoff: time.Minute}); err != nil {
		t.Fatal(err)
	}
	set := (*commands)[0].Lookup("updates", "0", "u", "$set").Document()
	if set.Lookup("retryCount").AsInt64() != 1 || set.Lookup("status").StringValue() != "pending" || set.Lookup("nextRetryAt").StringValue() == "" {
		t.Fatal(set)
	}
}
