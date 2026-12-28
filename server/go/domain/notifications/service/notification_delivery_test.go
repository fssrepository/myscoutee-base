package service

import (
	"errors"
	"reflect"
	"slices"
	"testing"
	"time"
	_ "time/tzdata"

	"go.mongodb.org/mongo-driver/v2/bson"
)

func TestPushWindowUsesLocalOpeningHourAcrossClockChanges(t *testing.T) {
	loc, err := time.LoadLocation("Europe/Bratislava")
	if err != nil {
		t.Fatal(err)
	}
	policy := pushPolicy{start: 8, end: 18}
	for _, tc := range []struct {
		name                 string
		month                time.Month
		day, hour, dayOffset int
	}{
		{"spring morning", time.March, 29, 1, 0}, {"spring evening", time.March, 29, 22, 1},
		{"autumn morning", time.October, 25, 1, 0}, {"autumn evening", time.October, 25, 22, 1},
		{"next month", time.April, 30, 18, 1},
	} {
		t.Run(tc.name, func(t *testing.T) {
			now := time.Date(2026, tc.month, tc.day, tc.hour, 15, 0, 0, loc)
			want := time.Date(2026, tc.month, tc.day+tc.dayOffset, 8, 0, 0, 0, loc)
			got := policy.opening(now)
			if !got.Equal(want) || !policy.inside(got) || policy.inside(got.Add(-time.Second)) {
				t.Fatalf("opening %v, want %v", got, want)
			}
		})
	}
}

func TestPushWindowBoundaries(t *testing.T) {
	for _, tc := range []struct {
		start, end, hour int
		inside           bool
	}{{8, 18, 7, false}, {8, 18, 8, true}, {8, 18, 18, false}, {22, 6, 23, true}, {22, 6, 5, true}, {22, 6, 6, false}, {22, 6, 12, false}, {8, 8, 3, true}, {0, 24, 23, true}} {
		now := time.Date(2026, 1, 5, tc.hour, 0, 0, 0, time.UTC)
		if (pushPolicy{start: tc.start, end: tc.end}).inside(now) != tc.inside {
			t.Error(tc)
		}
	}
}

func TestPushPayloadUsesSnapshotWithoutMutatingSavedContent(t *testing.T) {
	item := &pushItem{NotificationType: "chat-message", Body: "Message", Payload: map[string]string{
		"product_name": "Community", "product_logo_url": "/brand.png", "badge": "assets/logo/heart.png", "icon": "/assets/logo/heart.webp", "custom": "kept",
	}}
	data, web := pushPayload(item)
	if data["custom"] != "kept" || web.Title != "Community" || web.Body != "Message" || web.Tag != "chat-message" || web.Urgency != "high" || web.Link != "/game" || web.Icon != "/brand.png" || web.Badge != "/brand.png" {
		t.Fatal(data, web)
	}
	if item.Payload["badge"] != "assets/logo/heart.png" || item.Payload["title"] != "" {
		t.Fatal("modified stored snapshot")
	}
	item.Title, item.IconURL, item.ClickURL, item.NotificationType = "News", "/article.webp", "/news", "news"
	_, web = pushPayload(item)
	if web.Title != "News" || web.Icon != "/article.webp" || web.Link != "/news" || web.Urgency != "normal" {
		t.Fatal(web)
	}
}

func TestChatRecipientsExcludeConnectedMembersAndHonorDeviceSnapshot(t *testing.T) {
	worker := outboxWorker{registry: &NotificationRuleRegistry{Demo: true}, connected: func(demo bool, chat, user string) bool {
		return demo && chat == "room" && user == "online"
	}}
	item := &pushItem{NotificationType: "chat-message", RecipientUserIDs: []string{"online", "offline", "offline", " "}, Payload: map[string]string{"chatId": "room"}}
	if got := worker.recipients(item); !slices.Equal(got, []string{"offline"}) {
		t.Fatal(got)
	}
	item.NotificationType = "invite"
	if got := worker.recipients(item); !slices.Equal(got, []string{"online", "offline"}) {
		t.Fatal(got)
	}
	item.FirebaseDeliveryRequested = new(true)
	item.FirebaseDevices = map[string]map[string]string{"second": {"phone": "id2"}, "empty": {}, "first": {"phone": "id1"}}
	if got := worker.recipients(item); !slices.Equal(got, []string{"first", "second"}) {
		t.Fatal(got)
	}
}

func TestInboxWindowScopesRecipientWorkspaceAndReadState(t *testing.T) {
	inbox := Inbox{Recipient: "me"}
	for _, tc := range []struct {
		window Window
		limit  int
		query  bson.M
	}{
		{Window{}, 20, bson.M{"recipientUserId": "me", "readAtIso": nil}},
		{Window{Bucket: " ALL ", Workspace: "main", Limit: new(0)}, 1, bson.M{"recipientUserId": "me", "payload.workspaceGroupId": nil}},
		{Window{Bucket: "new", Workspace: "team", Limit: new(70)}, 50, bson.M{"recipientUserId": "me", "payload.workspaceGroupId": "team", "readAtIso": nil}},
		{Window{Bucket: "all", Workspace: "all"}, 20, bson.M{"recipientUserId": "me"}},
	} {
		tc.query["hiddenByBlock"] = bson.M{"$ne": true}
		got, err := inbox.filter(tc.window)
		if err != nil || !reflect.DeepEqual(got, tc.query) || tc.window.limit() != tc.limit {
			t.Fatal(got, err)
		}
	}
	if _, err := inbox.filter(Window{Bucket: "other"}); !errors.Is(err, ErrWindow) {
		t.Fatal(err)
	}
}

func TestNotificationLinksAndCategoryPrecedence(t *testing.T) {
	for link, want := range map[string]string{
		"": "/game", "https://example.test": "/game", "https://example.test/events/1?a=2#seat": "/events/1?a=2#seat",
		"///chat": "/chat", "/cards/one%20two": "/cards/one%20two", "/invalid%": "/game",
	} {
		if got := internalPath(link); got != want {
			t.Errorf("%s => %s", link, got)
		}
	}
	for kind, want := range map[string]string{
		"announcement-closed": "scheduled", "event-member-approved": "event-admin", "chat-message": "chat", "event-invite": "event",
		"asset-review": "asset", "event-stage": "event-admin", "event-scheduler": "scheduled", "moderation": "app-admin", "profile": "user",
	} {
		if got := category(&pushItem{NotificationType: kind}); got != want {
			t.Errorf("%s => %s", kind, got)
		}
	}
}
