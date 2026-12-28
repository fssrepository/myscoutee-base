package service

import (
	"context"
	"math"
	"strconv"
	"strings"
	"time"

	"go.mongodb.org/mongo-driver/v2/bson"
	"go.mongodb.org/mongo-driver/v2/mongo/options"

	store "github.com/fssrepository/myscoutee-base/server/go/common/mongo"
	"github.com/fssrepository/myscoutee-base/server/go/common/util"
	accounts "github.com/fssrepository/myscoutee-base/server/go/domain/accounts/service"
	"github.com/fssrepository/myscoutee-base/server/go/domain/chat/api"
	"github.com/fssrepository/myscoutee-base/server/go/domain/chat/mapper"
)

type PageQuery struct {
	Filter, Sort, Direction, Secondary, Cursor, Start, End, CaseStatus string
	Limit                                                              int64
	Admin, Pending                                                     bool
}

type MemberPage struct {
	IDs   []string
	Total int64
}

func (q PageQuery) bounds() (int64, int64) {
	limit := min(100, q.Limit)
	if limit <= 0 {
		limit = 10
	}
	offset, err := strconv.ParseInt(strings.TrimSpace(q.Cursor), 10, 32)
	if err != nil {
		offset = 0
	}
	return max(0, offset), limit
}

func page(items []bson.M, total, offset int64) bson.M {
	var next any
	if end := offset + int64(len(items)); end < total && len(items) > 0 {
		next = strconv.FormatInt(end, 10)
	}
	return bson.M{"items": items, "total": min(total, math.MaxInt32), "nextCursor": next}
}

func (q PageQuery) order() bson.D {
	dir := -1
	if strings.EqualFold(strings.TrimSpace(q.Direction), "asc") {
		dir = 1
	}
	if strings.EqualFold(strings.TrimSpace(q.Sort), "relevance") || strings.EqualFold(strings.TrimSpace(q.Secondary), "relevant") {
		return bson.D{{Key: "unread", Value: dir}, {Key: "dateIso", Value: -1}, {Key: "id", Value: 1}}
	}
	return bson.D{{Key: "dateIso", Value: dir}, {Key: "id", Value: 1}}
}

func (q PageQuery) dates(admin bool) bson.M {
	dates := bson.M{}
	for op, raw := range map[string]string{"$gte": q.Start, "$lte": q.End} {
		value := strings.TrimSpace(raw)
		if value == "" {
			continue
		}
		if admin {
			ms := util.SortableDate(value)
			if ms == 0 && util.ParseInstant(value) == nil {
				continue
			}
			value = util.ISO(time.UnixMilli(ms))
		}
		dates[op] = value
	}
	return dates
}

func (c Chats) Page(ctx context.Context, q PageQuery) (bson.M, int) {
	owner := mapper.Text(c.Profile, "userId")
	menu := c.menu(c.Profile)
	offset, limit := q.bounds()
	result := func(items []bson.M, total int64) bson.M {
		out := page(items, total, offset)
		out["chats"] = menu["chats"]
		out["chatCounters"] = menu["chat"]
		return out
	}
	start, end := util.SortableDate(q.Start), util.SortableDate(q.End)
	if owner == "" || start != 0 && end != 0 && start > end {
		return result([]bson.M{}, 0), 200
	}
	filter := strings.TrimSpace(q.Filter)
	var records []api.Chat
	var total int64
	var err error
	if q.Admin && filter == "service" {
		if !IsAdmin(c.Profile) {
			return nil, 403
		}
		records, total, err = c.supportPage(ctx, q, owner, offset, limit)
	} else {
		match := bson.M{"ownerUserId": owner, "archivedAtIso": nil}
		var channels bson.A
		for key := range strings.SplitSeq(filter, ",") {
			switch {
			case key == "contacts":
				channels = append(channels, "contact")
			case key == "appSupport" || key == "service" && c.Channels == nil:
				channels = append(channels, "appSupport", "supportCase")
			case c.Channels[key] != "":
				channels = append(channels, c.Channels[key])
			}
		}
		if len(channels) == 1 {
			match["channelType"] = channels[0]
		} else if len(channels) > 1 {
			match["channelType"] = bson.M{"$in": channels}
		}
		if dates := q.dates(false); len(dates) > 0 {
			match["dateIso"] = dates
		}
		collection := c.DB.Collection(api.ChatCollection)
		records, err = store.Find[api.Chat](ctx, collection, match, options.Find().SetSort(q.order()).SetSkip(offset).SetLimit(limit))
		if err == nil {
			total, err = store.PageTotal(ctx, collection, match, offset, limit, len(records))
		}
	}
	if err != nil {
		return nil, 503
	}
	var details map[string]PageDetails
	if c.PresentPage != nil && len(records) > 0 {
		// Resolve current event membership before fetching the page's profile summaries.
		details, err = c.PresentPage(ctx, c.DB, records)
		if err != nil {
			return nil, 503
		}
	}
	var ids []string
	for _, chat := range records {
		ids = append(ids, chat.MemberIDs...)
		ids = append(ids, chat.LastSenderID, chat.LastSubjectUserID)
	}
	profiles, err := c.Profiles(ctx, ids)
	if err != nil {
		return nil, 503
	}
	items := make([]bson.M, 0, len(records))
	for i := range records {
		item := mapper.Chat(&records[i], profiles, c.Profile, c.Counters != nil)
		if d, ok := details[records[i].ChatID]; ok {
			item["metrics"], item["navigationContext"] = d.Metrics, d.NavigationContext
			if d.CanLeave {
				item["canLeave"] = true
			}
		}
		items = append(items, item)
	}
	return result(items, total), 200
}

func (c Chats) supportPage(ctx context.Context, q PageQuery, owner string, offset, limit int64) ([]api.Chat, int64, error) {
	// Select the viewer's copy before filtering status, so stale copies cannot re-open a case.
	pipeline := bson.A{
		bson.M{"$match": bson.M{"channelType": bson.M{"$in": bson.A{"appSupport", "supportCase"}}, "supportCase.status": bson.M{"$exists": true}, "id": bson.M{"$type": "string", "$ne": ""}, "supportBaseGroupId": c.Profile["workspaceGroupId"]}},
		bson.M{"$addFields": bson.M{"_supportViewerCopy": bson.M{"$cond": bson.A{bson.M{"$eq": bson.A{"$ownerUserId", owner}}, 1, 0}}}},
		bson.M{"$sort": bson.D{{Key: "_supportViewerCopy", Value: -1}, {Key: "dateIso", Value: -1}, {Key: "_id", Value: 1}}},
		bson.M{"$group": bson.M{"_id": "$id", "selected": bson.M{"$first": "$$ROOT"}}},
		bson.M{"$replaceRoot": bson.M{"newRoot": "$selected"}},
	}
	match := bson.M{}
	switch s := strings.ToLower(strings.TrimSpace(q.CaseStatus)); s {
	case "pending", "warned", "picked", "solved", "blocked":
		match["supportCase.status"] = s
	}
	if dates := q.dates(true); len(dates) > 0 {
		match["dateIso"] = dates
	}
	if len(match) > 0 {
		pipeline = append(pipeline, bson.M{"$match": match})
	}
	pipeline = append(pipeline, bson.M{"$facet": bson.M{
		"metadata": bson.A{bson.M{"$count": "total"}}, "items": bson.A{bson.M{"$sort": q.order()}, bson.M{"$skip": offset}, bson.M{"$limit": limit}},
	}})
	rows, err := c.DB.Collection(api.ChatCollection).Aggregate(ctx, pipeline)
	if err != nil {
		return nil, 0, err
	}
	defer rows.Close(ctx)
	if !rows.Next(ctx) {
		return nil, 0, rows.Err()
	}
	var out struct {
		Metadata []struct{ Total int64 }
		Items    []api.Chat
	}
	if err = rows.Decode(&out); err != nil {
		return nil, 0, err
	}
	if len(out.Metadata) == 0 {
		return out.Items, 0, nil
	}
	return out.Items, out.Metadata[0].Total, nil
}

func (c Chats) Members(ctx context.Context, id string, q PageQuery) (bson.M, int) {
	snap, status := c.Require(ctx, id)
	if status != 200 {
		return nil, status
	}
	offset, limit := q.bounds()
	state := "accepted"
	if q.Pending {
		state = "pending"
	}
	items := []bson.M{}
	if c.MemberPage != nil {
		selected, err := c.MemberPage(ctx, c.DB, snap.Viewer, snap.Actor, state, offset, limit)
		if err != nil {
			return nil, 503
		}
		if selected != nil {
			profiles, err := c.Profiles(ctx, selected.IDs)
			if err != nil {
				return nil, 503
			}
			for _, id := range selected.IDs {
				if u := profiles[id]; u != nil {
					items = append(items, mapper.Member(u, state))
				}
			}
			return page(items, selected.Total, offset), 200
		}
	}
	ids := util.DistinctIDs(snap.Viewer.MemberIDs)
	if q.Pending || len(ids) == 0 {
		return page(items, 0, offset), 200
	}
	users := c.DB.Collection("users")
	match := accounts.VisiblePeerFilter(snap.Actor)
	if allowed, ok := match["userId"].(bson.M); ok {
		allowed["$in"] = ids
	} else {
		match["userId"] = bson.M{"$in": ids}
	}
	profiles, err := store.Find[bson.M](ctx, users, match, options.Find().SetProjection(bson.M{"userId": 1, "name": 1, "initials": 1, "gender": 1, "images": 1}).SetSort(bson.D{{Key: "userId", Value: 1}}).SetSkip(offset).SetLimit(limit))
	if err != nil {
		return nil, 503
	}
	total, err := store.PageTotal(ctx, users, match, offset, limit, len(profiles))
	if err != nil {
		return nil, 503
	}
	for _, u := range profiles {
		items = append(items, mapper.Member(u, state))
	}
	return page(items, total, offset), 200
}
