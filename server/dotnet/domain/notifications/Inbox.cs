using System.Text;
using Microsoft.AspNetCore.WebUtilities;
namespace MyScoutee;

public static class Inbox
{
    static BsonValue Key(string id) => ObjectId.TryParse(id, out var oid) ? new BsonObjectId(oid) : new BsonString(id);
    static Doc Visible(string uid) => new() { { "recipientUserId", uid }, { "hiddenByBlock", new Doc("$ne", true) } };
    public static Task<long> Unread(IMongoDatabase db, string uid) =>
        db.Table("userNotifications").CountDocumentsAsync(Visible(uid).Add("readAtIso", BsonNull.Value));

    internal static async Task HideSender(IMongoDatabase db, IClientSessionHandle tx, string recipient, string sender, bool hide)
    {
        var rows = db.Table("userNotifications");
        var update = hide ? new Doc("$set", new Doc("hiddenByBlock", true)) : new Doc("$unset", new Doc("hiddenByBlock", ""));
        var changed = await rows.UpdateManyAsync(tx, new Doc { { "recipientUserId", recipient }, { "senderUserId", sender } }, update);
        if (changed.MatchedCount == 0) return;
        var count = await rows.CountDocumentsAsync(tx, Visible(recipient).Add("readAtIso", BsonNull.Value));
        await db.Table("users").UpdateOneAsync(tx, new Doc("userId", recipient), new Doc("$set", new Doc("activities.notifications", count)));
    }

    static long Revision(Doc row)
    {
        var value = row.GetValue("revision", BsonNull.Value);
        return value is BsonInt64 or BsonInt32 ? Math.Max(1L, value.ToInt64()) : 1L;
    }

    static string? Optional(string value) => value.Length > 0 ? value : null;

    static async Task<List<View>> Records(IMongoDatabase db, ICollection<Doc> rows)
    {
        var ids = rows.Select(r => r.Text("senderUserId")).Where(v => v != "").Distinct().ToArray();
        Dictionary<string, Doc> senders = [];
        if (ids.Length > 0)
        {
            var people = await db.Table("users").Find(new Doc("userId", new Doc("$in", new BsonArray(ids))))
                .Project<Doc>(new Doc { { "userId", 1 }, { "name", 1 }, { "images", 1 } }).ToListAsync();
            foreach (var u in people) senders[u.Text("userId")] = u;
        }
        List<View> list = [];
        foreach (var r in rows)
        {
            var sender = senders.GetValueOrDefault(r.Text("senderUserId"));
            var payload = r.Object("payload");
            var item = r.Strings("recipientUserId kind category title message actionPath sourceType sourceId");
            item["id"] = r.Id();
            item["createdAtIso"] = r.Text("createdDate");
            item["readAtIso"] = Optional(r.Text("readAtIso"));
            item["senderUserId"] = Optional(r.Text("senderUserId"));
            item["senderName"] = Optional(sender.Text("name")) ?? Optional(payload.Text("senderName"));
            item["senderAvatarUrl"] = sender.List("images").OfType<BsonString>()
                .Select(s => s.Value.Trim()).FirstOrDefault(s => s.Length > 0) ?? Optional(payload.Text("senderAvatarUrl"));
            item["payload"] = BsonTypeMapper.MapToDotNetValue(payload);
            item["occurrenceCount"] = Math.Max(1, r.CountOf("occurrenceCount"));
            item["revision"] = Revision(r);
            list.Add(item);
        }
        return list;
    }
    static string Bucket(string name) => name.Trim().ToLowerInvariant() switch
    {
        "" or "new" => "new",
        "all" => "all",
        _ => throw Reject(400)
    };

    public static async Task<View> Page(IMongoDatabase db, Doc user, Doc q, bool sync = false)
    {
        var uid = user.Text("userId");
        var bucket = Bucket(q.Text("bucket"));
        var workspace = q.Text("workspace");
        var limit = Math.Clamp(q.Contains("limit") ? q.CountOf("limit") : 20, 1, 50);
        var rows = db.Table("userNotifications");
        var query = Visible(uid);
        if (bucket == "new") query.Add("readAtIso", BsonNull.Value);
        if (workspace is not ("" or "all")) query.Add("payload.workspaceGroupId", workspace == "main" ? BsonNull.Value : new BsonString(workspace));
        var tail = sync ? q.Object("loadedTail") : new Doc();
        var known = sync ? q.List("knownItems") : new BsonArray();
        if (known.Count > 500) throw Reject(400);
        var cursor = q.Text("cursor");
        if (!sync && cursor.Length > 0)
        {
            try
            {
                if (!System.Text.RegularExpressions.Regex.IsMatch(cursor, @"\A[a-zA-Z0-9_-]+=*\z")) throw Reject(400);
                var parts = Encoding.UTF8.GetString(WebEncoders.Base64UrlDecode(cursor.TrimEnd('='))).Split('\n');
                if (parts.Length != 3 || Bucket(parts[0]) != bucket || Chats.ChatInstant(parts[1]) == null || string.IsNullOrWhiteSpace(parts[2])) throw Reject(400);
                tail = new Doc { { "createdAtIso", parts[1] }, { "id", parts[2].Trim() } };
            }
            catch (FormatException) { throw Reject(400); }
        }
        var total = await rows.CountDocumentsAsync(query);
        var count = bucket == "new" && !query.Contains("payload.workspaceGroupId") ? total : await Unread(db, uid);
        var result = new View { { "total", total }, { "unreadCount", Math.Min(int.MaxValue, count) }, { "muted", user.Object("notificationPreferences").Flag("muted") } };
        var match = new Doc(query.Elements);
        if (tail.Text("createdAtIso") is { Length: > 0 } date && tail.Text("id") is { Length: > 0 } last)
        {
            match.Add("$or", new BsonArray{new Doc("createdDate",new Doc(sync?"$gt":"$lt",date)),
                new Doc{{"createdDate",date},{"_id",new Doc(sync?"$gte":"$lt",Key(last))}}});
        }
        var loaded = await rows.Find(match).Sort(new Doc { { "createdDate", -1 }, { "_id", -1 } }).Limit(sync ? Math.Min(500, known.Count + limit) : limit + 1).ToListAsync();
        if (sync)
        {
            Dictionary<string, long> revisions = [];
            foreach (var k in known.OfType<Doc>()) if (k.Text("id") is { Length: > 0 } id) revisions[id] = Revision(k);
            Dictionary<string, Doc> cache = [];
            if (revisions.Count > 0)
            {
                var ids = new BsonArray(revisions.Keys.Select(Key));
                var cached = await rows.Find(query.Add("_id", new Doc("$in", ids))).ToListAsync();
                foreach (var row in cached) cache[row.Id()] = row;
            }
            result["removedIds"] = revisions.Keys.Except(cache.Keys).ToArray();
            foreach (var row in loaded) cache[row.Id()] = row;
            result["upserts"] = await Records(db, cache.Values.Where(r => revisions.GetValueOrDefault(r.Id()) != Revision(r)).ToArray());
        }
        else
        {
            result["nextCursor"] = null;
            if (loaded.Count > limit)
            {
                loaded.RemoveAt(limit);
                var edge = loaded[^1];
                var raw = string.Join('\n', bucket, edge.Text("createdDate"), edge.Id());
                result["nextCursor"] = WebEncoders.Base64UrlEncode(Encoding.UTF8.GetBytes(raw));
            }
            result["records"] = await Records(db, loaded);
        }
        return result;
    }
    static async Task<IResult> Authenticated(HttpContext ctx, Func<Doc, Task<IResult>> handle)
    {
        try
        {
            var user = await Session.Identify(ctx);
            if (user.Text("userId") == "") throw Reject(401);
            return await handle(user);
        }
        catch (MongoException) { throw Reject(503); }
    }

    public static void MapInbox(this WebApplication app)
    {
        app.MapGet("/notifications", Task<IResult> (HttpContext ctx) => Authenticated(ctx, async user =>
        {
            var query = new Doc { { "bucket", ctx.Param("bucket") }, { "workspace", ctx.Param("workspace") }, { "limit", ctx.Number("limit", 20) }, { "cursor", ctx.Param("cursor") } };
            return Results.Json(await Page(ctx.Db(), user, query));
        }));
        app.MapPost("/notifications/sync", Task<IResult> (HttpContext ctx) => Authenticated(ctx, async user =>
            Results.Json(await Page(ctx.Db(), user, await ctx.Body(), true))));
        app.MapPost("/notifications/{id}/read", (HttpContext ctx, string id) => Authenticated(ctx, async user =>
        {
            id = id.Trim();
            if (id.Length == 0) throw Reject(400);
            var uid = user.Text("userId");
            var rows = ctx.Db().Table("userNotifications");
            var query = Visible(uid).Add("_id", Key(id));
            var ts = Iso();
            var update = new Doc{{"updatedUser",new Doc("$literal",uid)},{"readAtIso",ts},{"updatedDate",ts},
                {"revision",new Doc("$add",new BsonArray{new Doc("$ifNull",new BsonArray{"$revision",1}),1})}};
            PipelineDefinition<Doc, Doc> pipeline = new Doc[] { new("$set", update) };
            var row = await rows.FindOneAndUpdateAsync(new Doc(query.Elements).Add("readAtIso", BsonNull.Value), Builders<Doc>.Update.Pipeline(pipeline),
                new FindOneAndUpdateOptions<Doc> { ReturnDocument = ReturnDocument.After });
            if (row != null) await ctx.Db().Table("users").UpdateOneAsync(new Doc("userId", uid), new Doc("$inc", new Doc("activities.notifications", -1)));
            else row = await rows.Find(query).FirstOrDefaultAsync() ?? throw Reject(404);
            var unreadCount = Math.Min(int.MaxValue, await Unread(ctx.Db(), uid));
            return Results.Json(new { notification = (await Records(ctx.Db(), [row]))[0], unreadCount });
        }));
        app.MapPut("/notifications/preferences", Task<IResult> (HttpContext ctx) => Authenticated(ctx, async user =>
        {
            var input = await ctx.Body();
            if (input.GetValue("muted", BsonNull.Value) is not BsonBoolean muted) throw Reject(400);
            await ctx.Db().Table("users").UpdateOneAsync(new Doc("userId", user["userId"]), new Doc("$set", new Doc("notificationPreferences.muted", muted)));
            return Results.Json(new { muted = muted.Value });
        }));
    }
}
