package service

import (
	"cmp"
	"context"
	"encoding/base64"
	"errors"
	"maps"
	"net/url"
	"slices"
	"strings"
	"time"

	"go.mongodb.org/mongo-driver/v2/bson"
	"go.mongodb.org/mongo-driver/v2/mongo"
	"go.mongodb.org/mongo-driver/v2/mongo/options"

	store "github.com/fssrepository/myscoutee-base/server/go/common/mongo"
	"github.com/fssrepository/myscoutee-base/server/go/common/util"
	"github.com/fssrepository/myscoutee-base/server/go/domain/accounts/api"
	profiles "github.com/fssrepository/myscoutee-base/server/go/domain/accounts/repository"
	"github.com/fssrepository/myscoutee-base/server/go/domain/notifications/document"
	"github.com/fssrepository/myscoutee-base/server/go/domain/notifications/repository"
)

func (i Inbox) accounts() api.InboxAccounts {
	if i.Accounts != nil {
		return i.Accounts
	}
	return profiles.NotificationProfiles{DB: i.DB}
}

type Inbox struct {
	Accounts  api.InboxAccounts
	DB        *mongo.Database
	Recipient string
	Muted     bool
	Community bool
}

type KnownItem struct {
	ID       string `json:"id"`
	Revision int64  `json:"revision"`
}

type Boundary struct {
	ID      string `json:"id"`
	Created string `json:"createdAtIso"`
}

type Window struct {
	Bucket    string      `json:"bucket"`
	Workspace string      `json:"workspace"`
	Limit     *int        `json:"limit"`
	Known     []KnownItem `json:"knownItems"`
	Tail      Boundary    `json:"loadedTail"`
}

var ErrWindow = errors.New("invalid notification window")

type notification = document.UserNotification

func (i Inbox) collection() *mongo.Collection {
	return i.DB.Collection(document.UserNotificationCollection)
}

func bucket(s string) string { return cmp.Or(strings.ToLower(strings.TrimSpace(s)), "new") }
func (w Window) limit() int {
	if w.Limit == nil {
		return 20
	}
	return min(50, max(1, *w.Limit))
}

func (i Inbox) filter(w Window) (bson.M, error) {
	f := bson.M{"recipientUserId": i.Recipient, "hiddenByBlock": bson.M{"$ne": true}}
	switch bucket(w.Bucket) {
	case "new":
		f["readAtIso"] = nil
	case "all":
	default:
		return nil, ErrWindow
	}
	if strings.TrimSpace(w.Workspace) != "" && w.Workspace != "all" {
		if w.Workspace == "main" {
			f["payload.workspaceGroupId"] = nil
		} else {
			f["payload.workspaceGroupId"] = w.Workspace
		}
	}
	return f, nil
}

func (i Inbox) Unread(ctx context.Context) (int64, error) {
	return i.collection().CountDocuments(ctx, bson.M{"recipientUserId": i.Recipient, "hiddenByBlock": bson.M{"$ne": true}, "readAtIso": nil})
}

func (i Inbox) summary(ctx context.Context, filter bson.M) (bson.M, error) {
	total, err := i.collection().CountDocuments(ctx, filter)
	if err != nil {
		return nil, err
	}
	unread, err := i.Unread(ctx)
	muted := i.Muted
	if err == nil && i.Accounts != nil {
		muted, err = i.Accounts.Muted(ctx, i.Recipient)
	}
	return bson.M{"unreadCount": min(unread, 2147483647), "muted": muted, "total": total}, err
}

func (i Inbox) fetch(ctx context.Context, filter bson.M, limit int, tail Boundary, older bool) ([]notification, error) {
	f := maps.Clone(filter)
	if tail.Created != "" && tail.ID != "" {
		dateOp, idOp := "$gt", "$gte"
		if older {
			dateOp, idOp = "$lt", "$lt"
		}
		f["$or"] = bson.A{bson.M{"createdDate": bson.M{dateOp: tail.Created}}, bson.M{"createdDate": tail.Created, "_id": bson.M{idOp: store.MongoID(tail.ID)}}}
	}
	return store.Find[notification](ctx, i.collection(), f, options.Find().SetSort(bson.D{{Key: "createdDate", Value: -1}, {Key: "_id", Value: -1}}).SetLimit(int64(limit)))
}

func (i Inbox) Page(ctx context.Context, w Window, cursor string) (bson.M, error) {
	filter, err := i.filter(w)
	if err != nil {
		return nil, err
	}
	var tail Boundary
	if cursor = strings.TrimSpace(cursor); cursor != "" {
		data, err := base64.RawURLEncoding.DecodeString(strings.TrimRight(cursor, "="))
		fields := strings.Split(string(data), "\n")
		if err != nil || len(fields) != 3 || bucket(fields[0]) != bucket(w.Bucket) || util.ParseExactInstant(fields[1]) == nil || strings.TrimSpace(fields[2]) == "" {
			return nil, ErrWindow
		}
		tail = Boundary{strings.TrimSpace(fields[2]), fields[1]}
	}
	result, err := i.summary(ctx, filter)
	if err != nil {
		return nil, err
	}
	rows, err := i.fetch(ctx, filter, w.limit()+1, tail, true)
	if err != nil {
		return nil, err
	}
	result["nextCursor"] = nil
	if len(rows) > w.limit() {
		rows = rows[:w.limit()]
		last := rows[len(rows)-1]
		result["nextCursor"] = base64.RawURLEncoding.EncodeToString([]byte(bucket(w.Bucket) + "\n" + last.CreatedDate + "\n" + string(last.ID)))
	}
	result["records"], err = i.dto(ctx, rows)
	return result, err
}

func (i Inbox) Sync(ctx context.Context, w Window) (bson.M, error) {
	filter, err := i.filter(w)
	if err != nil {
		return nil, err
	}
	revisions := map[store.MongoID]int64{}
	ids := []store.MongoID{}
	size := 0
	for _, item := range w.Known {
		id := store.MongoID(strings.TrimSpace(item.ID))
		if id == "" {
			continue
		}
		size++
		if size > 500 {
			return nil, ErrWindow
		}
		if _, ok := revisions[id]; !ok {
			ids = append(ids, id)
		}
		revisions[id] = max(1, item.Revision)
	}
	cached := map[store.MongoID]notification{}
	if len(ids) > 0 {
		f := bson.M{"recipientUserId": i.Recipient, "hiddenByBlock": bson.M{"$ne": true}, "_id": bson.M{"$in": ids}}
		rows, err := store.Find[notification](ctx, i.collection(), f)
		if err != nil {
			return nil, err
		}
		for _, row := range rows {
			cached[row.ID] = row
		}
	}
	removed := []store.MongoID{}
	rows := []notification{}
	positions := map[store.MongoID]int{}
	add := func(row notification) {
		if revision(row) == revisions[row.ID] {
			return
		}
		if pos, ok := positions[row.ID]; ok {
			rows[pos] = row
			return
		}
		positions[row.ID] = len(rows)
		rows = append(rows, row)
	}
	for _, id := range ids {
		row, found := cached[id]
		g := row.Payload["workspaceGroupId"]
		matches := strings.TrimSpace(w.Workspace) == "" || w.Workspace == "all" || w.Workspace == "main" && strings.TrimSpace(g) == "" || w.Workspace != "main" && w.Workspace == g
		if !found || !matches || bucket(w.Bucket) == "new" && strings.TrimSpace(row.ReadAtISO) != "" {
			removed = append(removed, id)
			continue
		}
		add(row)
	}
	loaded, err := i.fetch(ctx, filter, min(500, size+w.limit()), w.Tail, false)
	if err != nil {
		return nil, err
	}
	for _, row := range loaded {
		add(row)
	}
	result, err := i.summary(ctx, filter)
	if err != nil {
		return nil, err
	}
	result["removedIds"] = removed
	result["upserts"], err = i.dto(ctx, rows)
	return result, err
}

func revision(row notification) int64 {
	if row.Revision == nil {
		return 1
	}
	return max(1, *row.Revision)
}

func (i Inbox) readUpdate(now string) mongo.Pipeline {
	return mongo.Pipeline{bson.D{{Key: "$set", Value: bson.M{"updatedUser": bson.M{"$literal": i.Recipient}, "readAtIso": now, "updatedDate": now, "revision": bson.M{"$add": bson.A{bson.M{"$ifNull": bson.A{"$revision", int64(1)}}, int64(1)}}}}}}
}

// A nil selection acknowledges the whole channel. An empty selection changes nothing.
func (i Inbox) MarkChatRead(ctx context.Context, chat string, ids []string) error {
	if i.Recipient == "" || chat == "" || (ids != nil && len(ids) == 0) {
		return nil
	}
	f := bson.M{"recipientUserId": i.Recipient, "hiddenByBlock": bson.M{"$ne": true}, "kind": "chat-message", "sourceType": "chat", "sourceId": chat, "readAtIso": nil}
	if ids != nil {
		f["payload.messageId"] = bson.M{"$in": ids}
	}
	return i.markUnreadBySource(ctx, f)
}

func (i Inbox) MarkEventInvitationResolved(ctx context.Context, id string) error {
	if i.Recipient == "" || id == "" {
		return nil
	}
	return i.markUnreadBySource(ctx, bson.M{"recipientUserId": i.Recipient, "hiddenByBlock": bson.M{"$ne": true}, "kind": "event-invite", "sourceType": "event", "sourceId": id, "readAtIso": nil})
}

func (i Inbox) markUnreadBySource(ctx context.Context, f bson.M) error {
	result, err := i.collection().UpdateMany(ctx, f, i.readUpdate(util.ISO(time.Now())))
	if err != nil || result.ModifiedCount == 0 {
		return err
	}
	return i.accounts().IncrementUnreadCounter(ctx, i.Recipient, -int32(result.ModifiedCount))
}

func (i Inbox) Read(ctx context.Context, id string) (bson.M, error) {
	id = strings.TrimSpace(id)
	if id == "" {
		return nil, ErrWindow
	}
	now := util.ISO(time.Now())
	filter := bson.M{"recipientUserId": i.Recipient, "hiddenByBlock": bson.M{"$ne": true}, "_id": store.MongoID(id), "readAtIso": nil}
	// Only the request that changes unread to read decrements the account counter.
	update := i.readUpdate(now)
	row, err := store.One[notification](i.collection().FindOneAndUpdate(ctx, filter, update, options.FindOneAndUpdate().SetReturnDocument(options.After)))
	if err != nil {
		return nil, err
	}
	changed := row != nil
	if changed {
		err = i.accounts().IncrementUnreadCounter(ctx, i.Recipient, -1)
	} else {
		row, err = repository.RecipientNotification(ctx, i.DB, id, i.Recipient)
	}
	if err != nil {
		return nil, err
	}
	if row == nil {
		return nil, mongo.ErrNoDocuments
	}
	unread, err := i.Unread(ctx)
	if err != nil {
		return nil, err
	}
	records, err := i.dto(ctx, []notification{*row})
	if err != nil {
		return nil, err
	}
	result := bson.M{"notification": records[0], "unreadCount": min(unread, 2147483647)}
	if i.Community {
		result["communityActivityDelta"] = 0
		if changed && row.SourceType == "community" && row.Payload["communityAttention"] == "members" {
			result["communityActivityDelta"] = -1
		}
	}
	return result, nil
}

func (i Inbox) SetMuted(ctx context.Context, muted bool) (bson.M, error) {
	err := i.accounts().SetMuted(ctx, i.Recipient, muted)
	return bson.M{"muted": muted}, err
}

func (i Inbox) dto(ctx context.Context, rows []notification) ([]bson.M, error) {
	senders := map[string]api.Sender{}
	for _, row := range rows {
		if row.SenderUserID != "" {
			senders[row.SenderUserID] = api.Sender{}
		}
	}
	if len(senders) > 0 {
		users, err := i.accounts().Senders(ctx, slices.Collect(maps.Keys(senders)))
		if err != nil {
			return nil, err
		}
		for _, u := range users {
			senders[u.UserID] = u
		}
	}
	nullable := func(s ...string) any {
		if v := util.FirstNonBlank(s...); v != "" {
			return v
		}
		return nil
	}
	trim := strings.TrimSpace
	out := make([]bson.M, 0, len(rows))
	for _, r := range rows {
		s := senders[r.SenderUserID]
		if r.Payload == nil {
			r.Payload = map[string]string{}
		}
		count := int32(1)
		if r.OccurrenceCount != nil {
			count = max(1, *r.OccurrenceCount)
		}
		out = append(out, bson.M{
			"id": r.ID, "recipientUserId": trim(r.RecipientUserID), "kind": trim(r.Kind), "category": trim(r.Category),
			"title": trim(r.Title), "message": trim(r.Message), "createdAtIso": trim(r.CreatedDate), "readAtIso": nullable(r.ReadAtISO),
			"senderUserId": nullable(r.SenderUserID), "senderName": nullable(s.Name, r.Payload["senderName"]), "senderAvatarUrl": nullable(s.AvatarURL, r.Payload["senderAvatarUrl"]),
			"actionPath": trim(r.ActionPath), "sourceType": trim(r.SourceType), "sourceId": trim(r.SourceID), "payload": r.Payload, "occurrenceCount": count, "revision": revision(r),
		})
	}
	return out, nil
}

func category(i *document.NotificationOutboxItem) string {
	switch i.NotificationType {
	case "case-reminder", "announcement-closed":
		return "scheduled"
	case "event-member-approved":
		return "event-admin"
	}
	all := strings.ToLower(strings.Join([]string{i.NotificationType, i.RecipientScope, i.EntityType}, " "))
	has := func(keys ...string) bool {
		for _, k := range keys {
			if strings.Contains(all, k) {
				return true
			}
		}
		return false
	}
	switch {
	case has("scheduled", "scheduler", "random-group", "random-room"):
		return "scheduled"
	case has("app-admin", "admin-param", "moderation"):
		return "app-admin"
	case has("asset"):
		return "asset"
	case has("chat"):
		return "chat"
	case has("event"):
		if has("manager", "admin", "stage", "tournament", "ticketing", "checkout") {
			return "event-admin"
		}
		return "event"
	}
	return "user"
}

func internalPath(raw string) string {
	u, err := url.Parse(raw)
	if err != nil || u.Path == "" {
		return "/game"
	}
	path := "/" + strings.TrimLeft(u.EscapedPath(), "/")
	if u.RawQuery != "" {
		path += "?" + u.RawQuery
	}
	if u.Fragment != "" {
		path += "#" + u.EscapedFragment()
	}
	return path
}

func (o Outbox) materialize(ctx context.Context, i *document.NotificationOutboxItem, now string) error {
	p := i.Payload
	rows := o.DB.Collection(document.UserNotificationCollection)
	var accounts api.InboxAccounts = profiles.NotificationProfiles{DB: o.DB}
	if o.Routing.InboxAccounts != nil {
		accounts = o.Routing.InboxAccounts(o.Demo)
	}
	for _, recipient := range i.RecipientUserIDs {
		key := cmp.Or(i.SyncKey, string(i.ID)) + ":" + recipient
		message := bson.M{"outboxId": string(i.ID), "kind": i.NotificationType, "category": category(i), "title": util.FirstNonBlank(i.Title, p["title"], "Notification"),
			"message": util.FirstNonBlank(i.Body, p["body"], "You have a new update."), "senderUserId": util.FirstNonBlank(p["senderUserId"], p["actorUserId"], i.CreatedUser),
			"actionPath": internalPath(cmp.Or(i.ClickURL, p["url"])), "sourceType": i.EntityType, "sourceId": i.EntityID, "payload": p, "createdDate": i.CreatedDate, "createdUser": i.CreatedUser, "updatedDate": now, "updatedUser": i.CreatedUser}
		var increment bool
		if group := strings.TrimSpace(p["notification_aggregation_key"]); group != "" {
			filter := bson.M{"aggregationKey": recipient + ":" + group}
			update := bson.M{"$setOnInsert": bson.M{"syncKey": key, "recipientUserId": recipient}, "$set": message, "$inc": bson.M{"occurrenceCount": 1, "revision": int64(1)}, "$unset": bson.M{"readAtIso": "", "hiddenByBlock": ""}}
			previous, err := store.One[notification](rows.FindOneAndUpdate(ctx, filter, update, options.FindOneAndUpdate().SetUpsert(true)))
			if err != nil {
				return err
			}
			increment = previous == nil || previous.ReadAtISO != "" || previous.HiddenByBlock
		} else {
			message["recipientUserId"] = recipient
			message["occurrenceCount"] = 1
			message["revision"] = int64(1)
			result, err := rows.UpdateOne(ctx, bson.M{"syncKey": key}, bson.M{"$setOnInsert": message}, options.UpdateOne().SetUpsert(true))
			if mongo.IsDuplicateKeyError(err) {
				continue
			}
			if err != nil {
				return err
			}
			increment = result.UpsertedCount > 0
		}
		if increment {
			if err := accounts.IncrementUnreadCounter(ctx, recipient, 1); err != nil {
				return err
			}
		}
	}
	return nil
}
