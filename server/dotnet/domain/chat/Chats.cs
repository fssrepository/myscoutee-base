namespace MyScoutee;

public static class Chats
{
    public const string Root = "/activities/chats";
    static readonly Doc Fields = new() { { "_id", 0 }, { "userId", 1 }, { "name", 1 }, { "initials", 1 }, { "gender", 1 }, { "images", 1 }, { "status", 1 }, { "profileStatus", 1 } };
    public static (int start, int size) Bounds(HttpContext ctx, int fallback = 10)
    {
        int.TryParse(ctx.Param("cursor"), out var skip);
        var limit = ctx.Number("limit", fallback);
        return (Math.Max(0, skip), Math.Min(100, limit > 0 ? limit : fallback));
    }
    public static View Page(List<View> items, int start, long total)
    {
        long end = (long)start + items.Count;
        return new View { { "items", items }, { "total", total }, { "nextCursor", items.Count > 0 && end < total ? end.ToString() : null } };
    }
    public static async Task<(List<Doc> items, long total)> Fetch(IMongoCollection<Doc> rows, Doc query, Doc sort, int start, int size, Doc? projection = null)
    {
        var cursor = rows.Find(query).Sort(sort).Skip(start).Limit(size);
        var items = await (projection == null ? cursor : cursor.Project<Doc>(projection)).ToListAsync();
        var total = items.Count < size && (items.Count > 0 || start == 0) ? (long)start + items.Count : await rows.CountDocumentsAsync(query);
        return (items, total);
    }
    public static async Task<(Doc viewer, List<Doc> copies)> Require(IMongoDatabase db, Doc user, string id)
    {
        var copies = await db.Table("chats").Find(new Doc("id", id)).ToListAsync();
        var uid = user.Text("userId");
        var viewer = copies.FirstOrDefault(c => c.Text("ownerUserId") == uid) ?? copies.FirstOrDefault(c => c.List("memberIds").Contains(uid) ||
            user.Flag("admin") && (c.Text("channelType") is "appSupport" or "supportCase") && user.Text("workspaceGroupId") == c.Text("supportBaseGroupId"));
        return (viewer ?? throw Reject(404), copies);
    }
    public static async Task<Dictionary<string, Doc>> Profiles(IMongoDatabase db, IEnumerable<string> ids)
    {
        var values = ids.Where(id => id != "").Distinct().ToArray();
        if (values.Length == 0) return [];
        var users = await db.Table("users").Find(new Doc("userId", new Doc("$in", new BsonArray(values)))).Project<Doc>(Fields).ToListAsync();
        return users.ToDictionary(u => u.Text("userId"));
    }
    public static Doc Avatar(Doc user) => new() { { "id", user.Text("userId") }, { "initials", user.Text("initials") }, { "gender", user.Text("gender") } };
    public static View Member(Doc user)
    {
        var v = user.Strings("name initials gender");
        v["id"] = user.Text("userId");
        v["imageUrl"] = user.List("images").FirstOrDefault()?.AsString ?? "";
        v["status"] = "accepted";
        return v;
    }
    static IEnumerable<string> Ids(Doc row) => row.List("memberIds").OfType<BsonString>().Select(v => v.Value);
    static View Chat(Doc row, Dictionary<string, Doc> people)
    {
        var view = row.Strings("id avatar title lastMessage lastSenderId");
        var ids = Ids(row).ToArray();
        view["memberIds"] = ids;
        view["members"] = ids.Where(people.ContainsKey).Select(id => Member(people[id])).ToArray();
        foreach (var k in "dateIso contextStartAtIso contextEndAtIso channelType ownerId ownerStatus distanceKm distanceMetersExact supportCase".Split(' ')) view[k] = row.Value(k);
        view["unread"] = row.CountOf("unread");
        view["revision"] = Math.Max(1, row.CountOf("revision"));
        return view;
    }
    public static async Task<View> Listing(HttpContext ctx, Doc user, bool simple = false, string? context = null)
    {
        var (start, size) = simple ? (0, 100) : Bounds(ctx);
        var query = new Doc("ownerUserId", user["userId"]);
        var filter = context ?? ctx.Param("contextFilter");
        if (filter == "contacts") query["channelType"] = "contact";
        if (filter is "appSupport" or "service") query["channelType"] = new Doc("$in", new BsonArray { "appSupport", "supportCase" });
        var date = new Doc();
        if (ctx.Param("rangeStartIso") is { Length: > 0 } from) date["$gte"] = from;
        if (ctx.Param("rangeEndIso") is { Length: > 0 } to) date["$lte"] = to;
        if (date.ElementCount > 0) query["dateIso"] = date;
        var dir = ctx.Param("sortDirection") == "asc" ? 1 : -1;
        var sort = ctx.Param("sort") == "relevance" || ctx.Param("secondaryFilter") == "relevant" ?
            new Doc { { "unread", dir }, { "dateIso", -1 }, { "id", 1 } } : new Doc { { "dateIso", dir }, { "id", 1 } };
        var (items, total) = await Fetch(ctx.Db().Table("chats"), query, sort, start, size);
        var people = await Profiles(ctx.Db(), items.SelectMany(Ids));
        var counters = Profile.Menu(user);
        var result = Page(items.Select(r => Chat(r, people)).ToList(), start, total);
        result["chats"] = counters["chats"];
        result["chatCounters"] = counters["chat"];
        return result;
    }
    public static async Task<View> ById(IMongoDatabase db, Doc user, string id)
    {
        var (row, _) = await Require(db, user, id);
        return Chat(row, await Profiles(db, Ids(row)));
    }
    public static async Task<Doc> Actor(HttpContext ctx)
    {
        var u = await Session.Identify(ctx);
        if (!ctx.Request.Query.ContainsKey("userId")) throw Reject(400);
        return u;
    }

    public static async Task<string[]> ApprovedPair(IMongoDatabase db, string[] ids)
    {
        Array.Sort(ids, StringComparer.Ordinal);
        var pair = $"{ids[0].Length}:{ids[0]}{ids[1]}";
        if (!await db.Table("contactChatAccess").Find(new Doc { { "_id", pair }, { "status", "approved" } }).AnyAsync()) throw Reject(403);
        return ids;
    }

    static async Task<IResult> Contact(HttpContext ctx)
    {
        var user = await Session.Identify(ctx);
        var actor = user.Text("accountUserId") is { Length: > 0 } account ? account : user.Text("userId");
        var target = (await ctx.Body()).Text("targetUserId");
        if (target == "" || target == actor) throw Reject(400);
        var db = ctx.Db();
        var ids = await ApprovedPair(db, [actor, target]);
        var fields = Fields.DeepClone().AsBsonDocument.Add("workspaceGroupId", 1).Add("deletedAtIso", 1);
        var people = await db.Table("users").Find(new Doc("userId", new Doc("$in", new BsonArray(ids)))).Project<Doc>(fields).ToListAsync();
        var users = people.Where(u => u.Text("deletedAtIso") == "" && !u.Text("profileStatus").Equals("deleted", StringComparison.OrdinalIgnoreCase)).ToDictionary(u => u.Text("userId"));
        if (users.Count != 2 || users[actor].GetValue("workspaceGroupId", BsonNull.Value) != users[target].GetValue("workspaceGroupId", BsonNull.Value)) throw Reject(404);
        var id = "c-contact-" + System.Buffers.Text.Base64Url.EncodeToString(System.Text.Encoding.UTF8.GetBytes(string.Join("\n", ids)));
        var rows = db.Table("chats");
        var ts = Iso();
        Doc Insert(string owner, string peer)
        {
            var name = users[peer].Text("name");
            var avatar = users[peer].Text("initials");
            if (avatar == "")
            {
                var parts = (name == "" ? peer : name).Split((char[]?)null, StringSplitOptions.RemoveEmptyEntries);
                avatar = (parts.Length == 1 ? parts[0][..Math.Min(2, parts[0].Length)] : $"{parts[0][0]}{parts[^1][0]}").ToUpperInvariant();
            }
            return new Doc("$setOnInsert", new Doc {
                { "id",id }, { "ownerUserId",owner }, { "channelType","contact" }, { "memberIds", new BsonArray(ids) },
                { "title",name }, { "avatar",avatar }, { "lastMessage","" }, { "lastSenderId","" },
                { "unread",0 }, { "revision",1L }, { "dateIso",ts }
            });
        }
        Doc Key(string owner) => new("_id", "chat-owner-copy:" + NameUuid(owner + "|" + id));
        await rows.UpdateOneAsync(Key(target), Insert(target, actor), new UpdateOptions { IsUpsert = true });
        var row = await rows.FindOneAndUpdateAsync(Key(actor), Insert(actor, target),
            new FindOneAndUpdateOptions<Doc> { IsUpsert = true, ReturnDocument = ReturnDocument.After });
        return Results.Json(Chat(row, users));
    }

    public static void MapChats(this WebApplication app)
    {
        app.MapPost(Root + "/contact", (Func<HttpContext, Task<IResult>>)Contact);
        app.MapGet(Root, async (HttpContext ctx) => { return Results.Json((await Listing(ctx, await Actor(ctx), true))["items"]); });
        app.MapGet(Root + "/page", async (HttpContext ctx) => { return Results.Json(await Listing(ctx, await Actor(ctx))); });
        app.MapGet(Root + "/by-id/{id}", async (HttpContext ctx, string id) => Results.Json(await ById(ctx.Db(), await Actor(ctx), id)));
        app.MapGet(Root + "/{id}/members/page", async (HttpContext ctx, string id) =>
        {
            var (row, _) = await Require(ctx.Db(), await Actor(ctx), id);
            var (start, size) = Bounds(ctx);
            if (ctx.Param("pendingOnly") == "true") return Results.Json(Page([], start, 0));
            var query = new Doc("userId", new Doc("$in", row.List("memberIds")));
            var (items, total) = await Fetch(ctx.Db().Table("users"), query, new Doc("userId", 1), start, size, Fields);
            return Results.Json(Page(items.Select(Member).ToList(), start, total));
        });
        app.MapGet(Root + "/{id}/header-sync", async (HttpContext ctx, string id) =>
        {
            var user = await Actor(ctx);
            var (row, _) = await Require(ctx.Db(), user, id);
            var chat = Chat(row, []);
            var result = new View();
            foreach (var key in "revision ownerStatus unread lastMessage lastSenderId dateIso contextStartAtIso contextEndAtIso".Split(' ')) result[key] = chat[key];
            var counters = Profile.Menu(user);
            result["changed"] = ctx.Number("knownRevision", -1) != (int)chat["revision"]!;
            result["chats"] = counters["chats"];
            result["chatCounters"] = counters["chat"];
            return Results.Json(result);
        });
    }
}
