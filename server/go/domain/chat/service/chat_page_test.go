package service

import (
	"context"
	"errors"
	"math"
	"testing"

	"github.com/fssrepository/myscoutee-base/server/go/domain/chat/api"
	"github.com/fssrepository/myscoutee-base/server/go/domain/chat/dto"
	"github.com/fssrepository/myscoutee-base/server/go/internal/mongotest"
	"go.mongodb.org/mongo-driver/v2/bson"
	"go.mongodb.org/mongo-driver/v2/mongo"
)

func chatRows(collection string, rows ...any) bson.D {
	return mongotest.Rows(collection, rows...)
}

func chatFixture(t *testing.T, replies ...bson.D) (Chats, *[]bson.Raw) {
	t.Helper()
	fixture := mongotest.New(t, replies...)
	return Chats{Directory: Directory{DB: fixture.DB}, Profile: bson.M{"userId": "me", "workspaceGroupId": "group"}}, &fixture.Commands
}

func TestChatPagingCombinedContexts(t *testing.T) {
	c, commands := chatFixture(t, chatRows(api.ChatCollection))
	c.Channels = map[string]string{"event": "mainEvent"}
	_, status := c.Page(t.Context(), PageQuery{Filter: "contacts,appSupport", Limit: 5})
	if status != 200 || len(*commands) != 1 {
		t.Fatalf("status %d, commands %d", status, len(*commands))
	}
	channels, err := (*commands)[0].Lookup("filter", "channelType", "$in").Array().Values()
	if err != nil || len(channels) != 3 || channels[0].StringValue() != "contact" ||
		channels[1].StringValue() != "appSupport" || channels[2].StringValue() != "supportCase" {
		t.Fatalf("channels %v, err %v", channels, err)
	}
}

func TestChatPagingAndFilters(t *testing.T) {
	for _, tc := range []struct{ name, filter, channel string }{
		{"contact", "contacts", "contact"}, {"support", "appSupport", ""}, {"extension", "events", "event"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			c, commands := chatFixture(t,
				chatRows(api.ChatCollection, bson.M{"id": "conversation", "ownerUserId": "me", "title": " Example ", "memberIds": bson.A{"friend"}}),
				chatRows("users", bson.M{"userId": "friend", "name": "Ada Example", "gender": "woman"}))
			c.Channels = map[string]string{"events": "event"}
			c.Counters = func(bson.M) bson.M { return bson.M{"chats": 7, "chat": bson.M{"all": 7}} }
			c.PresentPage = func(_ context.Context, _ *mongo.Database, rows []api.Chat) (map[string]PageDetails, error) {
				if len(rows) != 1 || rows[0].ChatID != "conversation" {
					t.Error("wrong presentation input")
				}
				return map[string]PageDetails{"conversation": {CanLeave: true, Metrics: bson.M{"members": 12}}}, nil
			}
			q := PageQuery{Cursor: " 2 ", Limit: 110, Sort: "relevance", Direction: "ASC", Filter: tc.filter, Start: " 2026-03-01 ", End: "2026-04-01"}
			got, status := c.Page(t.Context(), q)
			if status != 200 || got["total"] != int64(3) || got["nextCursor"] != nil || got["chats"] != 7 {
				t.Fatalf("page %v status %d", got, status)
			}
			item := got["items"].([]bson.M)[0]
			if item["canLeave"] != true || item["title"] != "Example" || item["metrics"].(bson.M)["members"] != 12 || item["members"].(bson.A)[0].(bson.M)["name"] != "Ada Example" {
				t.Fatal(item)
			}
			cmd := (*commands)[0]
			filter := cmd.Lookup("filter").Document()
			if filter.Lookup("ownerUserId").StringValue() != "me" || filter.Lookup("dateIso", "$gte").StringValue() != "2026-03-01" || cmd.Lookup("limit").AsInt64() != 100 || cmd.Lookup("skip").AsInt64() != 2 || cmd.Lookup("sort", "unread").AsInt64() != 1 || cmd.Lookup("sort", "dateIso").AsInt64() != -1 {
				t.Fatal(cmd)
			}
			if tc.channel != "" {
				if filter.Lookup("channelType").StringValue() != tc.channel {
					t.Error(filter)
				}
			} else if filter.Lookup("channelType", "$in").Array().Index(1).StringValue() != "supportCase" {
				t.Error(filter)
			}
		})
	}
}

func TestChatPageBoundsAndUnavailableData(t *testing.T) {
	for _, cursor := range []string{"-2", "2147483648", "garbage", ""} {
		offset, limit := (PageQuery{Cursor: cursor, Limit: -1}).bounds()
		if offset != 0 || limit != 10 {
			t.Fatal(offset, limit)
		}
	}
	if out := page([]bson.M{{}}, math.MaxInt64, 7); out["nextCursor"] != "8" || out["total"] != int64(math.MaxInt32) {
		t.Fatal(out)
	}
	c, cmd := chatFixture(t, bson.D{{Key: "ok", Value: 0}, {Key: "errmsg", Value: "offline"}})
	if out, status := c.Page(t.Context(), PageQuery{Start: "2026-04-02T00:00:00Z", End: "2026-04-01T00:00:00Z"}); status != 200 || out["total"] != int64(0) {
		t.Fatal(status, out)
	}
	if _, status := c.Page(t.Context(), PageQuery{Filter: "service", Admin: true}); status != 403 || len(*cmd) != 0 {
		t.Fatal(status)
	}
	if _, status := c.Page(t.Context(), PageQuery{}); status != 503 {
		t.Fatal(status)
	}
	c, _ = chatFixture(t, chatRows(api.ChatCollection, bson.M{"id": "one"}))
	c.PresentPage = func(context.Context, *mongo.Database, []api.Chat) (map[string]PageDetails, error) {
		return nil, errors.New("unavailable")
	}
	if _, status := c.Page(t.Context(), PageQuery{}); status != 503 {
		t.Fatal(status)
	}
}

func TestSupportPagesFilterAfterSelectingTheViewerCopy(t *testing.T) {
	data := bson.M{"metadata": bson.A{bson.M{"total": int64(5)}}, "items": bson.A{bson.M{"id": "case", "channelType": "supportCase", "supportCase": bson.M{"status": "solved"}}}}
	c, commands := chatFixture(t, chatRows(api.ChatCollection, data), chatRows(api.ChatCollection, bson.M{"_id": "solved", "count": 5}, bson.M{"_id": "pending", "count": -1}))
	c.Profile["hostTier"] = "admin"
	out, status := c.Page(t.Context(), PageQuery{Admin: true, Filter: "service", CaseStatus: " Solved ", Limit: 1, Start: "2026-01-01T00:00:00Z", End: "invalid"})
	if status != 200 || out["nextCursor"] != "1" || out["items"].([]bson.M)[0]["supportCase"].(bson.M)["status"] != "solved" {
		t.Fatal(status, out)
	}
	pipeline := (*commands)[0].Lookup("pipeline").Array()
	if pipeline.Index(0).Document().Lookup("$match", "supportBaseGroupId").StringValue() != "group" || pipeline.Index(3).Document().Lookup("$group", "_id").StringValue() != "$id" {
		t.Fatal(pipeline)
	}
	match := pipeline.Index(5).Document().Lookup("$match").Document()
	if match.Lookup("supportCase.status").StringValue() != "solved" || match.Lookup("dateIso", "$gte").Type == 0 || match.Lookup("dateIso", "$lte").Type != 0 {
		t.Fatal(match)
	}
	counts, err := c.SupportCaseCounts(t.Context(), "group")
	if err != nil || counts["pending"] != 0 || counts["solved"] != 5 {
		t.Fatal(counts, err)
	}
}

func TestChatAccessPrefersOwnerAndRestrictsSupport(t *testing.T) {
	other := bson.M{"id": "chat", "ownerUserId": "other", "memberIds": bson.A{"me"}}
	mine := bson.M{"id": "chat", "ownerUserId": "me", "revision": 4, "unread": -1}
	c, _ := chatFixture(t, chatRows(api.ChatCollection, other, mine), chatRows(api.ChatCollection, mine), chatRows(api.ChatCollection, mine), chatRows(api.ChatCollection, other))
	snap, status := c.Require(t.Context(), " chat ")
	if status != 200 || snap.Viewer.OwnerUserID != "me" {
		t.Fatal(status)
	}
	header, status := c.Header(t.Context(), "chat", new(int64(4)))
	if status != 200 || header["changed"] != false || header["unread"] != int32(0) {
		t.Fatal(header, status)
	}
	if got, status := c.ByID(t.Context(), "chat"); status != 200 || got["id"] != "chat" {
		t.Fatal(got, status)
	}
	c.Restrict = func(context.Context, *mongo.Database, *api.Chat, bson.M) (bool, error) { return false, nil }
	if _, status := c.Require(t.Context(), "chat"); status != 404 {
		t.Fatal(status)
	}
	c.Restrict = nil
	chat := &api.Chat{ChannelType: "supportCase", SupportBaseGroupID: "group"}
	for _, tc := range []struct {
		tier, group string
		allowed     bool
	}{{"admin", "group", true}, {"admin", "different", false}, {"member", "group", false}} {
		ok, err := c.access(t.Context(), chat, bson.M{"userId": "viewer", "workspaceGroupId": tc.group, "hostTier": tc.tier})
		if err != nil || ok != tc.allowed {
			t.Fatal(tc, err)
		}
	}
}

func TestMemberPagesOnlyResolveSelectedProfiles(t *testing.T) {
	for _, pending := range []bool{false, true} {
		c, _ := chatFixture(t, chatRows(api.ChatCollection, bson.M{"id": "chat", "ownerUserId": "me", "memberIds": bson.A{"me", "other"}}), chatRows("users", bson.M{"userId": "other", "name": "Other"}))
		state := "accepted"
		if pending {
			state = "pending"
			c.MemberPage = func(_ context.Context, _ *mongo.Database, _ *api.Chat, _ bson.M, s string, q PageQuery) (*MemberPage, error) {
				offset, limit := q.bounds()
				if s != "pending" || offset != 0 || limit != 10 {
					t.Fatal(s, offset, limit)
				}
				return &MemberPage{IDs: []string{"other", "missing"}, Total: 4, Next: "from-page"}, nil
			}
		}
		out, status := c.Members(t.Context(), "chat", PageQuery{Pending: pending})
		if status != 200 {
			t.Fatal(status)
		}
		rows := out["items"].([]bson.M)
		if len(rows) != 1 || rows[0]["id"] != "other" || rows[0]["status"] != state {
			t.Fatal(rows)
		}
		if pending && out["nextCursor"] != "from-page" {
			t.Fatal(out)
		}
	}
}

func TestContactsRespectDeletionAndWorkspace(t *testing.T) {
	for _, tc := range []struct {
		name    string
		profile bson.M
		want    int
	}{
		{"active", bson.M{"workspaceGroupId": "g"}, 200},
		{"deleted", bson.M{"workspaceGroupId": "g", "profileStatus": "deleted"}, 404},
		{"deleted timestamp", bson.M{"workspaceGroupId": "g", "deletedAtIso": "2026-01-01"}, 404},
		{"outside workspace", bson.M{"workspaceGroupId": "other"}, 404},
	} {
		t.Run(tc.name, func(t *testing.T) {
			tc.profile["userId"] = "other"
			c, _ := chatFixture(t, chatRows("users", bson.M{"userId": "me", "workspaceGroupId": "g"}, tc.profile))
			if _, status := c.ContactProfiles(t.Context(), "me", []string{"other"}, false); status != 403 {
				t.Fatal(status)
			}
			c.SavedContacts = func(context.Context, *mongo.Database, string, []string) (bool, error) { return true, nil }
			if _, status := c.ContactProfiles(t.Context(), "me", []string{"other"}, false); status != tc.want {
				t.Fatal(status)
			}
		})
	}
}

func TestMessageValidationBeforePersistence(t *testing.T) {
	var c Chats
	for _, tc := range []struct {
		action, key, text string
		status            int
	}{
		{"unknown", "id", "text", 404}, {"edit", "", "text", 400}, {"send", "", "  ", 400}, {"edit", "id", " ", 400}, {"delete", "id", "", 401},
	} {
		if _, status := c.WriteMessage(t.Context(), "chat", tc.key, tc.action, "", "", dto.MessageRequest{Text: tc.text}); status != tc.status {
			t.Errorf("%s %d", tc.action, status)
		}
	}
}

func TestPersonalBlockHidesRoomProfilesBeforePaging(t *testing.T) {
	room := bson.M{"id": "room", "ownerUserId": "me", "channelType": "contact", "contactGroup": true, "title": "Bob", "avatar": "B",
		"memberIds": bson.A{"me", "bob", "claire"}, "lastSenderId": "bob", "lastMessage": "hello"}
	for _, incoming := range []bool{false, true} {
		bob := bson.M{"userId": "bob", "name": "Bob"}
		if incoming {
			bob["blockedUserIds"] = bson.A{"me"}
		}
		c, cmds := chatFixture(t, chatRows(api.ChatCollection, room), chatRows("users", bson.M{"userId": "me"}, bob, bson.M{"userId": "claire"}),
			chatRows(api.ChatCollection, room), chatRows("users", bson.M{"userId": "me"}, bson.M{"userId": "claire"}), chatRows(api.ChatCollection, room), chatRows("users"))
		if !incoming {
			c.Profile["blockedUserIds"] = bson.A{"bob"}
		}
		out, status := c.Page(t.Context(), PageQuery{})
		if status != 200 || len(*cmds) != 2 {
			t.Fatal(status, *cmds)
		}
		item := out["items"].([]bson.M)[0]
		if item["lastSenderId"] != "" || item["lastMessage"] != "hello" || item["title"] != "" || item["avatar"] != "" || len(item["members"].(bson.A)) != 2 || len(item["memberIds"].([]string)) != 2 {
			t.Fatal(item)
		}
		page, status := c.Members(t.Context(), "room", PageQuery{})
		filter := (*cmds)[3].Lookup("filter").Document()
		if status != 200 || page["total"] != int64(2) || filter.Lookup("blockedUserIds", "$ne").StringValue() != "me" || filter.Lookup("userId", "$in").Array().Index(1).StringValue() != "bob" {
			t.Fatal(page, filter)
		}
		if !incoming && filter.Lookup("userId", "$nin").Array().Index(0).StringValue() != "bob" {
			t.Fatal(filter)
		}
		header, status := c.Header(t.Context(), "room", nil)
		if status != 200 || header["lastSenderId"] != nil || header["lastMessage"] != "hello" {
			t.Fatal(header, status)
		}
	}
}

func TestChatCursorContinuesTiesAcrossInsertsAndPageSizes(t *testing.T) {
	for _, order := range []string{"date", "relevance"} {
		row := func(id string) bson.M { return bson.M{"id": id, "dateIso": "2026-03-01", "unread": 2} }
		count := func(n int) bson.D { return chatRows("counts", bson.M{"n": n}) }
		c, cmd := chatFixture(t, chatRows(api.ChatCollection, row("a"), row("b"), row("c")), count(6),
			chatRows(api.ChatCollection, row("d"), row("e"), row("f")), count(7), chatRows(api.ChatCollection, row("f")), count(7))
		q := PageQuery{Limit: 3, Sort: order}
		for i, want := range []string{"c", "e", ""} {
			page, status := c.Page(t.Context(), q)
			if status != 200 || page["total"] != int64(min(6+i, 7)) {
				t.Fatal(page, status)
			}
			if i > 0 {
				filter := (*cmd)[i*2].Lookup("filter", "$and")
				tie := filter.Array().Index(1).Document().Lookup("$or", "1").Document()
				if tie.Lookup("id", "$gt").StringValue() != readCursor(q.Cursor).ID || (order == "relevance" && tie.Lookup("unread").AsInt64() != 2) {
					t.Fatal(tie)
				}
			}
			if want == "" {
				if page["nextCursor"] != nil || len(page["items"].([]bson.M)) != 1 {
					t.Fatal(page)
				}
				break
			}
			q.Cursor = page["nextCursor"].(string)
			q.Limit = 2
			if readCursor(q.Cursor).ID != want {
				t.Fatal(q.Cursor)
			}
		}
	}
}

func TestMemberPageUsesCurrentRosterAndLastScannedUser(t *testing.T) {
	c, cmd := chatFixture(t, chatRows(api.ChatCollection, bson.M{"id": "chat", "ownerUserId": "me", "memberIds": bson.A{"me", "new"}}), chatRows("users", bson.M{"userId": "new"}), chatRows("counts", bson.M{"n": 2}))
	out, status := c.Members(t.Context(), "chat", PageQuery{Cursor: chatCursor{ID: "left"}.encode(), Limit: 1})
	if status != 200 || out["nextCursor"] != nil || out["total"] != int64(2) {
		t.Fatal(out, status)
	}
	filter := (*cmd)[1].Lookup("filter", "$and").Array()
	if filter.Index(0).Document().Lookup("userId", "$in", "1").StringValue() != "new" || filter.Index(1).Document().Lookup("userId", "$gt").StringValue() != "left" {
		t.Fatal(filter)
	}
}

func TestChatPagingMissingValuesAndAscendingTies(t *testing.T) {
	for _, raw := range []string{"{", "{}"} {
		if readCursor(raw).ID != "" {
			t.Fatal(raw)
		}
	}
	if page(nil, 10, 0)["nextCursor"] != nil {
		t.Fatal("empty page cannot advance")
	}
	q := PageQuery{Direction: "asc", Secondary: "relevant", Start: "1970-01-01T00:00:00Z"}
	if q.dates(true)["$gte"] == nil {
		t.Fatal("epoch excluded")
	}
	cursor := chatCursor{ID: "last", At: "now"}
	if rows := q.after(cursor); len(rows) != 3 || rows[2].(bson.M)["unread"].(bson.M)["$ne"] != nil {
		t.Fatal(rows)
	}
	cursor.Unread = new(int32(2))
	if rows := q.after(cursor); len(rows) != 3 || rows[2].(bson.M)["unread"].(bson.M)["$gt"] != int32(2) {
		t.Fatal(rows)
	}
	cursor.Unread = nil
	q.Direction = "desc"
	if rows := q.after(cursor); len(rows) != 2 {
		t.Fatal(rows)
	}
	if got, status := (Chats{}).Page(t.Context(), q); status != 200 || len(got["items"].([]bson.M)) != 0 {
		t.Fatal(got, status)
	}
}

func TestChatPageEmptyAndFailedProjections(t *testing.T) {
	ctx := t.Context()
	count := chatRows("chats", bson.M{"n": 2})
	c, _ := chatFixture(t, chatRows("chats"), count, chatRows("chats", ownedChat()), count, chatRows("chats", api.Chat{MemberIDs: []string{"other"}}), mongotest.Failure())
	calls := 0
	c.PresentPage = func(context.Context, *mongo.Database, []api.Chat) (map[string]PageDetails, error) {
		calls++
		return map[string]PageDetails{"chat": {}}, nil
	}
	cursor := chatCursor{ID: "last", At: "now"}.encode()
	if got, status := c.Page(ctx, PageQuery{Admin: true, Filter: "contacts", Cursor: cursor}); status != 200 || got["nextCursor"] != nil || calls != 0 {
		t.Fatal(got, status, calls)
	}
	if got, status := c.Page(ctx, PageQuery{Limit: 1}); status != 200 || got["nextCursor"] != "1" || got["items"].([]bson.M)[0]["canLeave"] != nil {
		t.Fatal(got, status)
	}
	if got, status := c.Page(ctx, PageQuery{}); status != 503 || got != nil {
		t.Fatal(got, status)
	}
	c, _ = chatFixture(t, mongotest.Failure(), chatRows("chats"), chatRows("chats", bson.M{"metadata": "wrong"}), chatRows("chats", bson.M{"items": bson.A{}}))
	c.Profile["hostTier"] = "admin"
	for _, want := range []int{503, 200, 503, 200} {
		got, status := c.Page(ctx, PageQuery{Admin: true, Filter: "service", Cursor: cursor})
		if status != want || status == 200 && len(got["items"].([]bson.M)) != 0 {
			t.Fatal(got, status)
		}
	}
}

func TestMemberPageContinuationAndFallback(t *testing.T) {
	ctx := t.Context()
	f := mongotest.New(t, chatRows("users", bson.M{"userId": "b"}, bson.M{"userId": "c"}), chatRows("users", bson.M{"n": 3}))
	q := PageQuery{Cursor: chatCursor{ID: "a"}.encode(), Limit: 1}
	rows, total, next, err := q.MemberRows(ctx, f.DB.Collection("users"), bson.M{}, bson.M{"userId": 1})
	if err != nil || total != 3 || len(rows) != 1 || readCursor(next.(string)).ID != "b" {
		t.Fatal(rows, total, next, err)
	}
	room := ownedChat()
	empty := chatRows("chats", room)
	room.MemberIDs = []string{"me", "other"}
	room.ContactGroup = true
	full := chatRows("chats", room)
	c, commands := chatFixture(t, empty, full, full, mongotest.Failure(), full, full, mongotest.Failure())
	c.MemberPage = func(_ context.Context, _ *mongo.Database, _ *api.Chat, _ bson.M, state string, _ PageQuery) (*MemberPage, error) {
		if state == "pending" {
			return nil, nil
		}
		return nil, context.Canceled
	}
	if _, status := c.Members(ctx, "chat", PageQuery{}); status != 503 {
		t.Fatal(status)
	}
	if got, status := c.Members(ctx, "chat", PageQuery{Pending: true}); status != 200 || len(got["items"].([]bson.M)) != 0 {
		t.Fatal(got, status)
	}
	c.MemberPage = func(context.Context, *mongo.Database, *api.Chat, bson.M, string, PageQuery) (*MemberPage, error) {
		return &MemberPage{IDs: []string{"me"}}, nil
	}
	if _, status := c.Members(ctx, "chat", q); status != 503 {
		t.Fatal(status)
	}
	c.MemberPage = nil
	if _, status := c.Members(ctx, "chat", PageQuery{Pending: true}); status != 200 {
		t.Fatal(status)
	}
	if _, status := c.Members(ctx, "chat", PageQuery{}); status != 503 {
		t.Fatal(status)
	}
	if len(*commands) != 7 || (*commands)[3].Lookup("find").StringValue() != "users" || (*commands)[6].Lookup("find").StringValue() != "users" {
		t.Fatal("expected failures at selected and fallback profile queries")
	}
	c, _ = chatFixture(t, empty)
	if _, status := c.Members(ctx, "chat", PageQuery{}); status != 200 {
		t.Fatal(status)
	}
}

func TestRoomSelectionAndDirectoryFailures(t *testing.T) {
	ctx := t.Context()
	room := ownedChat()
	room.MemberIDs = []string{"me", "other"}
	peer := room
	peer.OwnerUserID = "other"
	c, _ := chatFixture(t, chatRows("chats", room), mongotest.Failure())
	c.Profile["accountUserId"] = "parent"
	if _, status := c.Require(ctx, " "); status != 404 {
		t.Fatal(status)
	}
	if _, status := c.Require(ctx, "chat"); status != 503 {
		t.Fatal(status)
	}
	delete(c.Profile, "accountUserId")
	if allowed, err := c.access(ctx, &room, nil); allowed || err != nil {
		t.Fatal(allowed, err)
	}
	// Group records do not require a separate direct-peer lookup.
	peer.ContactGroup = true
	room.ContactGroup = true
	c, _ = chatFixture(t, chatRows("chats", peer, peer, room), chatRows("chats", room), chatRows("chats", room), mongotest.Failure())
	c.Restrict = func(context.Context, *mongo.Database, *api.Chat, bson.M) (bool, error) { return true, nil }
	if got, status := c.Require(ctx, "chat"); status != 200 || got.Viewer.OwnerUserID != "me" {
		t.Fatal(status)
	}
	c.Restrict = func(context.Context, *mongo.Database, *api.Chat, bson.M) (bool, error) {
		return false, context.Canceled
	}
	if _, status := c.Require(ctx, "chat"); status != 503 {
		t.Fatal(status)
	}
	c.Restrict = nil
	if _, status := c.ByID(ctx, "chat"); status != 503 {
		t.Fatal(status)
	}
	c, _ = chatFixture(t, chatRows("chats"), chatRows("chats", bson.M{"dateIso": "recent"}), mongotest.Failure(), chatRows("chats", bson.M{"count": "bad"}))
	for _, want := range []string{"", "recent"} {
		if got, err := c.UnreadVersion(ctx, "me"); err != nil || got != want {
			t.Fatal(got, err)
		}
	}
	for range 2 {
		if _, err := c.SupportCaseCounts(ctx, ""); err == nil {
			t.Fatal("missing count error")
		}
	}
}
