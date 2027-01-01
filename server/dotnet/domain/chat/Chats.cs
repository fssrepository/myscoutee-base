using System.Text;
using System.Text.Json;
using System.Globalization;
namespace MyScoutee;

public static class Chats
{
    public const string Root = "/activities/chats";
    static readonly Doc Fields = new() { { "_id", 0 }, { "userId", 1 }, { "name", 1 }, { "initials", 1 }, { "gender", 1 }, { "images", 1 }, { "status", 1 }, { "profileStatus", 1 } };
    internal static (bool Admin, bool Pending) PageFlags(HttpContext ctx)
    {
        static bool Flag(string raw) => raw switch
        {
            "" or "0" or "f" or "F" or "false" or "False" or "FALSE" => false,
            "1" or "t" or "T" or "true" or "True" or "TRUE" => true,
            _ => throw Reject(400)
        };
        return (Flag(ctx.Param("adminServiceOnly")), Flag(ctx.Param("pendingOnly")));
    }
    static long? KnownRevision(HttpContext ctx)
    {
        var raw = ctx.Param("knownRevision");
        if (raw == "") return null;
        return long.TryParse(raw, System.Globalization.NumberStyles.AllowLeadingSign,
            System.Globalization.CultureInfo.InvariantCulture, out var value) ? value : throw Reject(400);
    }
    public static (int start, int size) Bounds(HttpContext ctx, int fallback = 10)
    {
        int.TryParse(ctx.Param("cursor"), out var skip);
        var limit = ctx.Number("limit", fallback);
        return (Math.Max(0, skip), Math.Min(100, limit > 0 ? limit : fallback));
    }
    public static View Page(List<View> items, int start, long total)
    {
        long end = (long)start + items.Count;
        return new View { { "items", items }, { "total", Math.Min(total, int.MaxValue) }, { "nextCursor", items.Count > 0 && end < total ? end.ToString() : null } };
    }
    public record Anchor(string id, string? at = null, int? unread = null);

    public static Anchor? ReadCursor(string raw)
    {
        if (!raw.StartsWith('{')) return null;
        try
        {
            // The object prefix above excludes a JSON null literal.
            var anchor = JsonSerializer.Deserialize<Anchor>(raw)!;
            return string.IsNullOrEmpty(anchor.id) ? null : anchor;
        }
        catch (JsonException) { return null; }
    }

    static Doc? After(Doc sort, Anchor? anchor)
    {
        if (anchor == null) return null;
        if (sort.Contains("userId")) return new Doc("userId", new Doc("$gt", anchor.id));
        if (string.IsNullOrEmpty(anchor.at)) return null;
        var key = sort.GetElement(0).Name;
        var op = sort[key].AsInt32 == 1 ? "$gt" : "$lt";
        if (key != "unread") return new Doc("$or", new BsonArray {
            new Doc(key, new Doc(op, anchor.at)),
            new Doc { { key, anchor.at }, { "id", new Doc(key == "sentAtIso" ? "$lt" : "$gt", anchor.id) } }
        });
        BsonValue n = anchor.unread.HasValue ? new BsonInt32(anchor.unread.Value) : BsonNull.Value;
        var rows = new BsonArray {
            new Doc { { "unread", n }, { "dateIso", new Doc("$lt", anchor.at) } },
            new Doc { { "unread", n }, { "dateIso", anchor.at }, { "id", new Doc("$gt", anchor.id) } }
        };
        if (anchor.unread.HasValue)
        {
            rows.Add(new Doc("unread", new Doc(op, n)));
            if (op == "$lt") rows.Add(new Doc("unread", BsonNull.Value));
        }
        else if (op == "$gt") rows.Add(new Doc("unread", new Doc("$ne", BsonNull.Value)));
        return new Doc("$or", rows);
    }

    public static async Task<(List<Doc> items, long total, string? next)> Fetch(IMongoCollection<Doc> rows, Doc query,
        Doc sort, int start, int size, Anchor? anchor, Doc? projection = null)
    {
        var after = After(sort, anchor);
        var match = after == null ? query : new Doc("$and", new BsonArray { query, after });
        var cursor = rows.Find(match).Sort(sort).Skip(start).Limit(after == null ? size : size + 1);
        var items = await (projection == null ? cursor : cursor.Project<Doc>(projection)).ToListAsync();
        var partial = after == null && items.Count < size && (items.Count > 0 || start == 0);
        var total = partial ? (long)start + items.Count : await rows.CountDocumentsAsync(query);
        var more = after == null ? items.Count > 0 && (long)start + items.Count < total : items.Count > size;
        if (items.Count > size) items.RemoveAt(size);
        if (!more) return (items, total, null);
        var last = items[^1];
        var next = new View { { "id", last.Text(sort.Contains("userId") ? "userId" : "id") } };
        if (sort.Contains("dateIso") && last.Text("dateIso").Length == 0)
            return (items, total, after == null ? ((long)start + items.Count).ToString() : null);
        if (!sort.Contains("userId"))
        {
            var messages = sort.Contains("sentAtIso");
            var date = last.Text(messages ? "sentAtIso" : "dateIso");
            if (date.Length > 0) next["at"] = date;
            if (!messages && last.GetValue("unread", BsonNull.Value).IsNumeric) next["unread"] = last.CountOf("unread");
        }
        return (items, total, JsonSerializer.Serialize(next));
    }

    public static async Task<(Doc viewer, List<Doc> copies)> Require(IMongoDatabase db, Doc user, string id, bool history = false)
    {
        var (viewer, copies, _, _) = await ResolveRoom(db, user, id, history);
        return (viewer, copies);
    }

    static bool IsSupportCase(Doc row) =>
        row.Text("channelType").Equals("supportCase", StringComparison.OrdinalIgnoreCase) ||
        row.GetValue("supportCase", BsonNull.Value) is Doc || row.Text("id").StartsWith("c-support-admin-", StringComparison.Ordinal);

    static object? SupportCaseView(Doc row)
    {
        if (!IsSupportCase(row)) return null;
        var record = row.Object("supportCase");
        var status = record.Text("status").ToLowerInvariant();
        var assignee = record.Object("assignee");
        return new
        {
            status = status is "warned" or "picked" or "solved" or "blocked" ? status : "pending",
            assignee = assignee.Text("userId") == "" ? null : assignee.Strings("userId name initials"),
            updatedAtIso = record.Text("updatedAtIso")
        };
    }

    static bool CanViewCopy(Doc row, Doc user)
    {
        if (IsSupportCase(row) && (user.Flag("admin") || IsChatAdmin(user)) || row.Text("channelType") == "appSupport" && user.Flag("admin"))
            return user.Text("workspaceGroupId") == row.Text("supportBaseGroupId");
        return ChatAccess.ProfileStrings(row, "memberIds").Contains(user.Text("userId"));
    }

    internal static async Task<(Doc viewer, List<Doc> copies, Dictionary<string, Doc>? peers, Doc actor)> ResolveRoom(
        IMongoDatabase db, Doc user, string id, bool history, int missingStatus = 404)
    {
        id = id.Trim();
        if (id == "") throw Reject(missingStatus);
        var parent = user.Text("accountUserId");
        if (parent != "" && parent != user.Text("userId"))
        {
            var key = new Doc("ownerUserId", parent).Add("id", id).Add("channelType", "contact");
            var room = await db.Table("chats").Find(key).FirstOrDefaultAsync();
            if (room.Text("channelType") == "contact")
            {
                user = await db.Table("users").Find(new Doc("userId", parent)).FirstOrDefaultAsync();
                if (user?.Text("userId") != parent) throw Reject(401);
            }
        }
        var uid = user.Text("userId");
        if (uid == "") throw Reject(401);
        var copies = await db.Table("chats").Find(new Doc { { "id", id }, { "archivedAtIso", BsonNull.Value } }).ToListAsync();
        var viewer = copies.FirstOrDefault(c => c.Text("ownerUserId") == uid) ?? copies.FirstOrDefault(c => CanViewCopy(c, user));
        if (viewer == null && history)
        {
            var archived = await db.Table("chats").Find(new Doc { { "id", id }, { "ownerUserId", uid }, { "archivedAtIso", new Doc("$ne", BsonNull.Value) } }).FirstOrDefaultAsync();
            if (archived?.Text("ownerUserId") == uid &&
                ChatInstant(archived.Text("archivedAtIso")) != null)
                return (new Doc(archived) { ["memberIds"] = new BsonArray() }, [], null, user);
        }
        if (viewer == null) throw Reject(missingStatus);
        if (viewer.Text("channelType") != "contact" || viewer.Flag("contactGroup") ||
            Ids(viewer).ToArray() is not [var a, var b]) return (viewer, copies, null, user);
        Dictionary<string, Doc> peers;
        try { peers = await Profiles(db, [a, b], access: true); }
        catch (MongoException) { throw Reject(503); }
        if (peers.TryGetValue(a, out var first) && ChatAccess.BlockedIds(first).Contains(b) ||
            peers.TryGetValue(b, out var second) && ChatAccess.BlockedIds(second).Contains(a)) throw Reject(missingStatus);
        return (viewer, copies, peers, user);
    }
    internal static string ChatInitials(Doc person, string name)
    {
        var initials = person.Text("initials");
        if (initials.Length > 0) return initials;
        var parts = name.Split((char[]?)null, StringSplitOptions.RemoveEmptyEntries);
        if (parts.Length == 0) return "CH";
        return (parts.Length == 1 ? string.Concat(parts[0].EnumerateRunes().Take(2))
            : $"{parts[0].EnumerateRunes().First()}{parts[^1].EnumerateRunes().First()}").ToUpperInvariant();
    }

    public static async Task<Dictionary<string, Doc>> Profiles(IMongoDatabase db, IEnumerable<string> ids, bool access = false)
    {
        var values = ids.Where(id => id != "").Distinct().ToArray();
        if (values.Length == 0) return [];
        var fields = access ? Fields.DeepClone().AsBsonDocument.Add("workspaceGroupId", 1).Add("deletedAtIso", 1).Add("blockedUserIds", 1).Add("city", 1) : Fields;
        var users = await db.Table("users").Find(new Doc("userId", new Doc("$in", new BsonArray(values)))).Project<Doc>(fields).ToListAsync();
        return users.ToDictionary(u => u.Text("userId"));
    }
    public static Doc Avatar(Doc user) => new() { { "id", user.Text("userId") }, { "initials", user.Text("initials") }, { "gender", user.Text("gender") } };
    public static View Member(Doc user)
    {
        var v = user.Strings("name initials gender");
        var id = user.Text("userId");
        var name = user.Text("name") is { Length: > 0 } label ? label : id;
        v["id"] = id;
        v["name"] = name;
        if (user.Text("initials").Length == 0)
            v["initials"] = string.Concat(name.Split((char[]?)null, StringSplitOptions.RemoveEmptyEntries).Take(2)
                .Select(word => Rune.ToUpperInvariant(Rune.GetRuneAt(word, 0)).ToString()));
        v["gender"] = user.Text("gender").Equals("woman", StringComparison.OrdinalIgnoreCase) ? "woman" : "man";
        v["imageUrl"] = ChatAccess.ProfileStrings(user, "images").FirstOrDefault();
        v["status"] = "accepted";
        return v;
    }
    internal static IEnumerable<string> Ids(Doc row) => row.List("memberIds").OfType<BsonString>().Select(v => v.Value);
    static IEnumerable<string> RoomProfiles(Doc row) =>
        ChatAccess.ProfileStrings(row, "memberIds").Append(row.Text("lastSenderId")).Append(row.Text("lastSubjectUserId"));

    internal sealed class Visibility(Dictionary<string, Doc> people, Doc viewer, Doc room)
    {
        readonly HashSet<string> excluded = ChatAccess.BlockedIds(viewer).ToHashSet();
        readonly string uid = viewer.Text("userId");
        public readonly string[] Members = ChatAccess.ProfileStrings(room, "memberIds").ToArray();
        public bool Hidden(string id) => excluded.Contains(id) ||
            people.TryGetValue(id, out var peer) && ChatAccess.BlockedIds(peer).Contains(uid);
        public bool Shared(string id) => Members.Contains(id) && Members.Contains(uid);
        public string Notice(string action, string subject)
        {
            if (subject == "") return action;
            var person = people.GetValueOrDefault(subject);
            var name = person.Text("name");
            if (name == "" || person.Text("status").Equals("D", StringComparison.OrdinalIgnoreCase) ||
                person.Text("profileStatus").Equals("deleted", StringComparison.OrdinalIgnoreCase) || !Shared(subject) && Hidden(subject))
                name = "A member";
            return name + " " + action;
        }
    }

    internal static View Chat(Doc row, Dictionary<string, Doc> people, Doc viewer, bool extended = false)
    {
        var view = row.Strings("id avatar title lastMessage lastSenderId");
        var visibility = new Visibility(people, viewer, row);
        var uid = viewer.Text("userId");
        var ids = visibility.Members.Where(id => !visibility.Hidden(id)).ToArray();
        view["lastMessage"] = visibility.Notice(row.Text("lastMessage"), row.Text("lastSubjectUserId"));
        if (visibility.Hidden(row.Text("lastSenderId"))) view["lastSenderId"] = "";
        if (row.Text("channelType") == "contact" && visibility.Members.Length != ids.Length) view["title"] = view["avatar"] = "";
        if (row.Flag("contactGroup")) view["contactGroup"] = true;
        var inviter = row.Text("invitedByUserId");
        if (inviter != "" && uid == row.Text("ownerUserId") && inviter != uid && ids.Contains(inviter)) view["invitedByUserId"] = inviter;
        if (extended)
        {
            foreach (var key in new[] { "eventId", "subEventId", "groupId" }) view[key] = row.Text(key);
            view["caseOfferId"] = row.Value("caseOfferId");
            view["metrics"] = view["navigationContext"] = null;
        }
        view["memberIds"] = ids;
        view["members"] = ids.Where(people.ContainsKey).Select(id => Member(people[id])).ToArray();
        foreach (var k in "dateIso contextStartAtIso contextEndAtIso channelType ownerId ownerStatus distanceKm distanceMetersExact".Split(' ')) view[k] = row.Value(k);
        view["supportCase"] = SupportCaseView(row);
        view["unread"] = row.CountOf("unread");
        view["revision"] = Math.Max(1, row.CountOf("revision"));
        return view;
    }
    internal static bool IsChatAdmin(Doc user) =>
        user.Text("hostTier").Equals("admin", StringComparison.OrdinalIgnoreCase) ||
        user.Text("statusText").Equals("admin workspace", StringComparison.OrdinalIgnoreCase) ||
        user.Text("userId") is "admin-demo-ava" or "admin-demo-noel";

    internal static string? ChatInstant(string raw, bool requireZone = true)
    {
        var match = System.Text.RegularExpressions.Regex.Match(raw,
            @"^\d{4}-\d\d-\d\d(?:T\d\d:\d\d(?::\d\d(\.\d{1,9})?(Z|[+-]\d\d:\d\d)?)?)?$");
        if (!match.Success || (requireZone && !match.Groups[2].Success)) return null;
        // Parse whole seconds separately so DateTimeOffset never rounds a later edit into the cutoff.
        var fraction = match.Groups[1];
        var seconds = raw.Remove(fraction.Index, fraction.Length);
        if (!DateTimeOffset.TryParse(seconds, CultureInfo.InvariantCulture, DateTimeStyles.AssumeUniversal, out var instant))
            return null;
        var iso = instant.UtcDateTime.ToString("yyyy-MM-dd'T'HH:mm:ss", CultureInfo.InvariantCulture)
            + "." + fraction.Value.TrimStart('.').PadRight(9, '0');
        return !match.Groups[2].Success && iso[..23] == "1970-01-01T00:00:00.000" ? null : iso;
    }

    static Doc PageInstants(Doc dates)
    {
        var bounds = new Doc();
        foreach (var date in dates)
        {
            if (ChatInstant(date.Value.AsString, requireZone: false) is string instant)
                bounds[date.Name] = instant[..23] + "Z";
        }
        return bounds;
    }

    static async Task<(List<Doc> items, long total, string? next)> SupportCases(IMongoCollection<Doc> rows, Doc user, string status, Doc bounds, Doc sort, int start, int size)
    {
        if (!IsChatAdmin(user)) throw Reject(403);
        var match = new Doc {
            { "channelType", new Doc("$in", new BsonArray { "appSupport", "supportCase" }) },
            { "supportBaseGroupId", user.GetValue("workspaceGroupId", BsonNull.Value) },
            { "supportCase.status", new Doc("$exists", true) },
            { "id", new Doc { { "$type", "string" }, { "$ne", "" } } }
        };
        // Select the viewer's copy before checking the status and date.
        var pipeline = new List<Doc> {
            new("$match", match),
            new("$addFields", new Doc("_viewer", new Doc("$eq", new BsonArray { "$ownerUserId", new Doc("$literal", user["userId"]) }))),
            new("$sort", new Doc { { "_viewer", -1 }, { "dateIso", -1 }, { "_id", 1 } }),
            new("$group", new Doc { { "_id", "$id" }, { "selected", new Doc("$first", "$$ROOT") } }),
            new("$replaceRoot", new Doc("newRoot", "$selected"))
        };
        var selected = new Doc();
        if (bounds.ElementCount > 0)
            selected["dateIso"] = new Doc(bounds.Select(b => new BsonElement(b.Name, b.Value.AsString.Replace(".000Z", "Z"))));
        if (status is "pending" or "warned" or "picked" or "solved" or "blocked") selected["supportCase.status"] = status;
        if (selected.ElementCount > 0) pipeline.Add(new Doc("$match", selected));
        pipeline.Add(new Doc("$facet", new Doc {
            { "metadata", new BsonArray { new Doc("$count", "total") } },
            { "items", new BsonArray { new Doc("$sort", sort), new Doc("$skip", start), new Doc("$limit", size) } }
        }));
        using var cursor = await rows.AggregateAsync<Doc>(pipeline.ToArray());
        var result = await cursor.FirstOrDefaultAsync();
        if (result == null) return ([], 0, null);
        var total = result.List("metadata").OfType<Doc>().FirstOrDefault()?.GetValue("total", 0).ToInt64() ?? 0;
        var items = result.List("items").OfType<Doc>().ToList();
        var end = (long)start + items.Count;
        return (items, total, items.Count > 0 && end < total ? end.ToString() : null);
    }

    public static async Task<View> Listing(HttpContext ctx, Doc user, bool simple = false, string? context = null)
    {
        var admin = !simple && context == null && PageFlags(ctx).Admin;
        var (start, size) = simple ? (0, 100) : Bounds(ctx);
        string Param(string key) => simple ? "" : ctx.Param(key);
        var query = new Doc { { "ownerUserId", user.Text("userId") }, { "archivedAtIso", BsonNull.Value } };
        var filter = context ?? Param("contextFilter");
        var channels = new BsonArray();
        foreach (var key in filter.Split(','))
        {
            if (key == "contacts") channels.Add("contact");
            else if (key is "appSupport" or "service") channels.Add("appSupport").Add("supportCase");
        }
        if (channels.Count > 0) query["channelType"] = channels.Count == 1 ? channels[0] : new Doc("$in", channels);
        var date = new Doc();
        var from = Param("rangeStartIso");
        var to = Param("rangeEndIso");
        if (from.Length > 0) date["$gte"] = from;
        if (to.Length > 0) date["$lte"] = to;
        if (date.ElementCount > 0) query["dateIso"] = date;
        var counters = Profile.Menu(user);
        var bounds = PageInstants(date);
        if (query.Text("ownerUserId") == "" || bounds.ElementCount == 2 &&
            !bounds.ContainsValue("1970-01-01T00:00:00.000Z") && string.CompareOrdinal(bounds.Text("$gte"), bounds.Text("$lte")) > 0)
            return new View { { "items", Array.Empty<View>() }, { "total", 0 }, { "nextCursor", null },
                { "chats", counters["chats"] }, { "chatCounters", counters["chat"] } };
        var dir = Param("sortDirection").Equals("asc", StringComparison.OrdinalIgnoreCase) ? 1 : -1;
        var sort = Param("sort").Equals("relevance", StringComparison.OrdinalIgnoreCase)
            || Param("secondaryFilter").Equals("relevant", StringComparison.OrdinalIgnoreCase) ?
            new Doc { { "unread", dir }, { "dateIso", -1 }, { "id", 1 } } : new Doc { { "dateIso", dir }, { "id", 1 } };
        var rows = ctx.Db().Table("chats");
        var (items, total, next) = admin && filter == "service"
            ? await SupportCases(rows, user, ctx.Param("supportCaseFilter").ToLowerInvariant(), bounds, sort, start, size)
            : await Fetch(rows, query, sort, start, size, simple ? null : ReadCursor(ctx.Param("cursor")));
        var people = await Profiles(ctx.Db(), items.SelectMany(RoomProfiles), access: true);
        var result = new View { { "items", items.Select(r => Chat(r, people, user)).ToList() }, { "total", Math.Min(total, int.MaxValue) }, { "nextCursor", next } };
        result["chats"] = counters["chats"];
        result["chatCounters"] = counters["chat"];
        return result;
    }
    public static async Task<View> ById(IMongoDatabase db, Doc user, string id)
    {
        var (row, _, peers, actor) = await ResolveRoom(db, user, id, false);
        return Chat(row, peers ?? await Profiles(db, RoomProfiles(row), access: true), actor);
    }
    public static async Task<Doc> Actor(HttpContext ctx)
    {
        var u = await Session.Identify(ctx);
        if (!ctx.Request.Query.ContainsKey("userId")) throw Reject(400);
        return u;
    }

    internal static string PairId(string[] ids) => $"{ids[0].Length}:{ids[0]}{ids[1]}";

    public static async Task<(string[] ids, long? version)> ApprovedPair(IMongoDatabase db, string[] ids)
    {
        Array.Sort(ids, StringComparer.Ordinal);
        var pair = PairId(ids);
        var permission = await db.Table("chatAccess").Find(new Doc { { "_id", pair }, { "status", "approved" } })
            .Project<Doc>(new Doc("version", 1)).FirstOrDefaultAsync();
        if (permission == null) throw Reject(403);
        return (ids, permission.GetValue("version", BsonNull.Value) is { IsNumeric: true } v ? v.ToInt64() : null);
    }

    internal static async Task<Doc?> DirectChat(IMongoDatabase db, string actor, string target)
    {
        var ids = new BsonArray { actor, target };
        var rows = await db.Table("chats").Find(new Doc {
            { "channelType", "contact" }, { "contactGroup", new Doc("$ne", true) }, { "archivedAtIso", BsonNull.Value },
            { "ownerUserId", new Doc("$in", ids) }, { "memberIds", new Doc { { "$all", ids }, { "$size", 2 } } }
        }).ToListAsync();
        var shared = rows.Where(row => row.Text("ownerUserId") == target).Select(row => row.Text("id")).ToHashSet();
        return rows.FirstOrDefault(row => row.Text("ownerUserId") == actor && shared.Contains(row.Text("id")));
    }

    internal static string RequestRoomId(string[] ids, long? version, bool pending = false)
    {
        var id = "c-contact-" + System.Buffers.Text.Base64Url.EncodeToString(System.Text.Encoding.UTF8.GetBytes(string.Join("\n", ids)));
        return version == null ? id : $"{id}.{version.Value + (pending ? 1 : 0)}";
    }

    static async Task<IResult> Contact(HttpContext ctx)
    {
        var user = await Session.Identify(ctx);
        var actor = user.Text("accountUserId") is { Length: > 0 } account ? account : user.Text("userId");
        var target = (await ctx.Body()).Text("targetUserId");
        if (actor == "") throw Reject(401);
        if (target == "" || target == actor) throw Reject(400);
        try { return await OpenContact(ctx.Db(), actor, target); }
        catch (MongoException) { throw Reject(503); }
    }

    static async Task<IResult> OpenContact(IMongoDatabase db, string actor, string target)
    {
        var (ids, version) = await ApprovedPair(db, [actor, target]);
        var users = await Profiles(db, ids, access: true);
        if (users.Count != 2 || !ChatAccess.Available(users[actor], users[target]) || !ChatAccess.Available(users[target], users[actor])) throw Reject(404);
        var current = await DirectChat(db, actor, target);
        var owner = new Doc("userId", actor);
        if (current != null) return Results.Json(await ById(db, owner, current.Text("id")));
        var id = RequestRoomId(ids, version);
        var rows = db.Table("chats");
        var ts = Iso();
        Doc Insert(string owner, string peer)
        {
            var name = users[peer].Text("name");
            var avatar = ChatInitials(users[peer], name == "" ? peer : name);
            return new Doc("$setOnInsert", new Doc {
                { "id",id }, { "ownerUserId",owner }, { "channelType","contact" }, { "memberIds", new BsonArray(ids) },
                { "title",name }, { "avatar",avatar }, { "lastMessage","" }, { "lastSenderId","" },
                { "unread",0 }, { "revision",1L }, { "dateIso",ts }
            });
        }
        for (int i = 0; i < ids.Length; i++)
            await rows.UpdateOneAsync(ChatAccess.RoomKey(ids[i], id), Insert(ids[i], ids[1 - i]), new UpdateOptions { IsUpsert = true });
        return Results.Json(await ById(db, owner, id));
    }

    internal static async ValueTask<object?> ReadChat(EndpointFilterInvocationContext context, EndpointFilterDelegate next)
    {
        try { return await next(context); }
        catch (MongoException) { throw Reject(503); }
    }

    public static void MapChats(this WebApplication app)
    {
        Func<HttpContext, Task<IResult>> snapshot = ChatAccess.Snapshot;
        app.MapPut("/navigator/chat-access/{userId}", snapshot);
        app.MapGet("/navigator/chat-access", snapshot);
        app.MapGet("/navigator/contacts/blocked", (Func<HttpContext, Task<IResult>>)ChatAccess.BlockedPage);
        app.MapPost(Root + "/{id}/leave", (HttpContext ctx, string id) => ChatAccess.Leave(ctx, id));
        app.MapPost(Root + "/contact", (Func<HttpContext, Task<IResult>>)Contact);
        var readFilter = ReadChat;
        app.MapGet(Root, async (HttpContext ctx) => { return Results.Json((await Listing(ctx, await Actor(ctx), true))["items"]); }).AddEndpointFilter(readFilter);
        app.MapGet(Root + "/page", async (HttpContext ctx) => { return Results.Json(await Listing(ctx, await Actor(ctx))); }).AddEndpointFilter(readFilter);
        app.MapGet(Root + "/by-id/{id}", async (HttpContext ctx, string id) => Results.Json(await ById(ctx.Db(), await Actor(ctx), id))).AddEndpointFilter(readFilter);
        app.MapGet(Root + "/{id}/members/page", async (HttpContext ctx, string id) =>
        {
            var owner = await Actor(ctx);
            var pending = PageFlags(ctx).Pending;
            var (start, size) = Bounds(ctx);
            var (row, _, _, user) = await ResolveRoom(ctx.Db(), owner, id, false);
            var ids = ChatAccess.ProfileStrings(row, "memberIds").Distinct().ToArray();
            if (ids.Length == 0 || pending) return Results.Json(Page([], start, 0));
            var allowed = new Doc("$in", new BsonArray(ids)).Add("$nin", new BsonArray(ChatAccess.BlockedIds(user)));
            var query = new Doc { { "userId", allowed }, { "blockedUserIds", new Doc("$ne", user.Text("userId")) } };
            var (items, total, next) = await Fetch(ctx.Db().Table("users"), query, new Doc("userId", 1), start, size, ReadCursor(ctx.Param("cursor")), Fields);
            return Results.Json(new { items = items.Select(Member), total = Math.Min(total, int.MaxValue), nextCursor = next });
        }).AddEndpointFilter(readFilter);
        app.MapGet(Root + "/{id}/header-sync", async (HttpContext ctx, string id) =>
        {
            var owner = await Actor(ctx);
            var known = KnownRevision(ctx);
            if (string.IsNullOrWhiteSpace(id)) throw Reject(400);
            var (row, _, peers, user) = await ResolveRoom(ctx.Db(), owner, id, false);
            var uid = user.Text("userId");
            if (row.Text("ownerUserId") != uid) throw Reject(404);
            var subjects = peers ?? await Profiles(ctx.Db(), [row.Text("lastSubjectUserId")], access: true);
            var chat = Chat(row, subjects, user);
            var sender = row.Text("lastSenderId");
            if (sender == "") chat["lastSenderId"] = null;
            else if (peers == null && sender != uid)
            {
                var filter = new Doc("userId", sender).Add("blockedUserIds", new Doc("$ne", uid));
                if (ChatAccess.BlockedIds(user).Contains(sender) ||
                    await ctx.Db().Table("users").Find(filter).Project<Doc>(new Doc("_id", 1)).FirstOrDefaultAsync() == null)
                    chat["lastSenderId"] = null;
            }
            var result = new View();
            foreach (var key in "revision ownerStatus unread lastMessage lastSenderId dateIso contextStartAtIso contextEndAtIso".Split(' ')) result[key] = chat[key];
            var counters = Profile.Menu(user);
            result["changed"] = known != (int)chat["revision"]!;
            result["chats"] = counters["chats"];
            result["chatCounters"] = counters["chat"];
            return Results.Json(result);
        }).AddEndpointFilter(readFilter);
    }
}
