using System.Globalization;
namespace MyScoutee;

public static partial class ChatAccess
{
    internal static IEnumerable<string> ProfileStrings(Doc user, string key) => user.List(key).OfType<BsonString>()
        .Select(id => id.Value.Trim()).Where(id => id != "");

    internal static string[] BlockedIds(Doc user) => ProfileStrings(user, "blockedUserIds").ToArray();

    public static bool Available(Doc owner, Doc peer, HashSet<string>? excluded = null) =>
        peer.Text("deletedAtIso") == "" && !peer.Text("profileStatus").Equals("deleted", StringComparison.OrdinalIgnoreCase)
        && owner.GetValue("workspaceGroupId", BsonNull.Value) == peer.GetValue("workspaceGroupId", BsonNull.Value)
        && !(excluded?.Contains(peer.Text("userId")) ?? BlockedIds(owner).Contains(peer.Text("userId"))) && !BlockedIds(peer).Contains(owner.Text("userId"));

    static View Card(Doc user)
    {
        var card = user.Strings("initials city");
        card["id"] = user.Text("userId");
        card["name"] = user.Text("name") is { Length: > 0 } name ? name : "Contact";
        card["avatarUrl"] = user.List("images").FirstOrDefault() is BsonString image ? image.Value : "";
        return card;
    }

    public static async Task<IResult> BlockedPage(HttpContext ctx)
    {
        var ids = BlockedIds(await Session.Identify(ctx));
        Chats.PageFlags(ctx);
        var (start, size) = Chats.Bounds(ctx);
        var selected = ids.Skip(start).Take(size).ToArray();
        Dictionary<string, Doc> people;
        try { people = await Chats.Profiles(ctx.Db(), selected, access: true); }
        catch (MongoException) { throw Reject(503); }
        var items = selected.Select(id => people.TryGetValue(id, out var u) ? Card(u) : new View { { "id", id } }).ToList();
        return Results.Json(Chats.Page(items, start, ids.Length));
    }

    static bool Visible(Doc row, string id, DateTimeOffset now)
    {
        if (row.Text("status") == "archived") return false;
        if (row.Text("eventId") == "") return true;
        var expires = row.Text("expiresAtIso");
        return row.Text("rightUserId") == id && row.Text("status") == "pending" &&
            (expires == "" || DateTimeOffset.TryParse(expires, CultureInfo.InvariantCulture, DateTimeStyles.AssumeUniversal, out var end) && end > now);
    }

    public static async Task<IResult> Snapshot(HttpContext ctx)
    {
        var owner = await Session.Identify(ctx);
        var id = owner.Text("userId");
        if (id is "" or "anonymousUser") throw Reject(401);
        try { return await ReadSnapshot(ctx, owner, id); }
        catch (MongoException) { throw Reject(503); }
    }

    static async Task<IResult> ReadSnapshot(HttpContext ctx, Doc owner, string id)
    {
        Doc? room = null;
        string? target = null, group = null;
        if (HttpMethods.IsPut(ctx.Request.Method))
        {
            target = (ctx.Request.RouteValues["userId"] as string ?? "").Trim();
            var (selectedGroup, count, blocked) = await Change(ctx, id, target, await ctx.Body());
            if (blocked != null) owner["blockedUserIds"] = blocked;
            if (count.HasValue) owner["contactRequestsPending"] = count.Value;
            group = selectedGroup;
        }
        var query = new Doc("$or", new BsonArray { new Doc("leftUserId", id), new Doc("rightUserId", id) });
        var rows = await ctx.Db().Table("chatAccess").Find(query).ToListAsync();
        var now = DateTimeOffset.UtcNow;
        rows.RemoveAll(row => !Visible(row, id, now));
        string PeerId(Doc row) => row.Text("leftUserId") == id ? row.Text("rightUserId") : row.Text("leftUserId");
        var ids = rows.Select(PeerId);
        var users = await Chats.Profiles(ctx.Db(), ids, access: true);
        users[id] = owner;
        var hidden = BlockedIds(owner);
        var excluded = hidden.ToHashSet();
        var records = new List<View>();
        foreach (var row in rows.OrderByDescending(r => r.Text("requestedAtIso"), StringComparer.Ordinal))
        {
            if (!users.TryGetValue(PeerId(row), out var peer) || !Available(owner, peer, excluded)) continue;
            if (row.Text("eventId") == "" && peer.Text("userId") == target && row.Text("groupChatId") == group)
            {
                var pending = row.Text("status") == "pending" && row.Text("requestedBy") == id;
                if (pending || row.Text("status") == "approved")
                    room = pending || group != ""
                        ? await ctx.Db().Table("chats").Find(new Doc {
                            { "id", InvitationId(row) }, { "ownerUserId", id }, { "archivedAtIso", BsonNull.Value }
                        }).FirstOrDefaultAsync()
                        : await Chats.DirectChat(ctx.Db(), id, target);
            }
            var contact = Card(peer);
            contact["userId"] = peer.Text("userId");
            contact["gender"] = peer.Text("gender") == "woman" ? "woman" : "man";
            contact["headline"] = "";
            contact["methods"] = Array.Empty<object>();
            contact["createdAtIso"] = row.Text("requestedAtIso");
            contact["updatedAtIso"] = row.Value("decidedAtIso") ?? contact["createdAtIso"];
            var record = row.Strings("requestedBy status requestedAtIso");
            record["id"] = row.Id();
            record["version"] = row.Value("version");
            record["decidedAtIso"] = row.Value("decidedAtIso");
            record["contact"] = contact;
            foreach (var field in new[] { "eventId", "message", "groupChatId" })
                if (row.Text(field) != "") record[field] = row.Value(field);
            records.Add(record);
        }
        var result = new View {
            { "records", records }, { "contacts", Array.Empty<object>() },
            { "pendingCount", owner.CountOf("contactRequestsPending") }, { "blockedCount", hidden.Length }
        };
        if (room != null) result["chat"] = Chats.Chat(room, users, owner, extended: true);
        return Results.Json(result);
    }
}
