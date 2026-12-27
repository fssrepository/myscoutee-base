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
				return map[string]PageDetails{"conversation": {Metrics: bson.M{"members": 12}}}, nil
			}
			q := PageQuery{Cursor: " 2 ", Limit: 110, Sort: "relevance", Direction: "ASC", Filter: tc.filter, Start: " 2026-03-01 ", End: "2026-04-01"}
			got, status := c.Page(t.Context(), q)
			if status != 200 || got["total"] != int64(3) || got["nextCursor"] != nil || got["chats"] != 7 {
				t.Fatalf("page %v status %d", got, status)
			}
			item := got["items"].([]bson.M)[0]
			if item["title"] != "Example" || item["metrics"].(bson.M)["members"] != 12 || item["members"].(bson.A)[0].(bson.M)["name"] != "Ada Example" {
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
			c.MemberPage = func(_ context.Context, _ *mongo.Database, _ *api.Chat, s string, offset, limit int64) (*MemberPage, error) {
				if s != "pending" || offset != 0 || limit != 10 {
					t.Fatal(s, offset, limit)
				}
				return &MemberPage{IDs: []string{"other", "missing"}, Total: 4}, nil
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
		if pending && out["nextCursor"] != "1" {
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
