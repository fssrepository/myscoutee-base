namespace MyScoutee;

public static partial class ChatAccess
{
    static string InvitationId(Doc row) => row.Text("groupChatId") is { Length: > 0 } group ? group :
        Chats.RequestRoomId([row.Text("leftUserId"), row.Text("rightUserId")],
            row.GetValue("version", BsonNull.Value).IsNumeric ? row["version"].ToInt64() : null, row.Text("status") == "pending");

    static Doc LiveAccess() => new("status", new Doc("$in", new BsonArray { "approved", "pending" }));

    static async Task<int?> Retire(IMongoDatabase db, IClientSessionHandle tx, Doc row, string actor, string stamp, CancellationToken token)
    {
        var version = row.GetValue("version", BsonNull.Value);
        if (version.IsNumeric && version.ToInt64() == long.MaxValue) throw Reject(409);
        var key = new Doc { { "_id", row["_id"] }, { "version", version }, { "status", row["status"] } };
        var state = new Doc { { "status", "archived" }, { "decidedAtIso", stamp }, { "version", version.IsNumeric ? version.ToInt64() + 1 : 0L } };
        var update = new Doc { { "$set", state }, { "$unset", new Doc("message", "") } };
        if ((await db.Table("chatAccess").UpdateOneAsync(tx, key, update)).MatchedCount == 0) throw Reject(409);
        if (row.Text("status") != "pending") return null;
        var peer = row.Text("requestedBy") == row.Text("leftUserId") ? row.Text("rightUserId") : row.Text("leftUserId");
        var id = row.Text("groupChatId");
        if (id != "")
            await db.Table("chats").UpdateManyAsync(tx, new Doc { { "id", id }, { "pendingMemberIds", peer }, { "archivedAtIso", BsonNull.Value } },
                new Doc("$pull", new Doc("pendingMemberIds", peer)));
        var count = await Pending(db.Table("users"), tx, peer, -1, token);
        return peer == actor ? count : null;
    }

    static async Task Archive(IMongoDatabase db, IClientSessionHandle tx, Doc room, string stamp)
    {
        var uid = room.Text("ownerUserId");
        var key = new Doc { { "_id", room["_id"] }, { "ownerUserId", uid }, { "archivedAtIso", BsonNull.Value } };
        var fields = new Doc { { "unread", 0 }, { "archivedAtIso", stamp } };
        if (room.Text("lastMessageId") == "" && room.Text("lastMessage") != "")
        {
            var match = new Doc("chatId", room["id"]).Add("sentAtIso", new Doc("$lte", stamp));
            var latest = await db.Table("chatMessages").Find(tx, match).Sort(Messages.Order).FirstOrDefaultAsync();
            if (latest != null && Messages.MessagePreview(latest)["lastMessage"] == room["lastMessage"])
                fields["lastMessageId"] = latest["id"];
        }
        var update = new Doc { { "$set", fields }, { "$inc", new Doc("revision", 1) } };
        var old = await db.Table("chats").FindOneAndUpdateAsync(tx, key, update, new FindOneAndUpdateOptions<Doc> { Projection = new Doc("unread", 1) });
        if (old != null && old.CountOf("unread") > 0)
            await db.Table("users").UpdateOneAsync(tx, new Doc("userId", uid), new Doc("$inc", Messages.Increments(room, -old.CountOf("unread"))));
    }

    static Doc Remove(string actor) => new() { { "$pull", new Doc("memberIds", actor) }, { "$inc", new Doc("revision", 1) } };

    static async Task<(string?, int?, BsonArray?)> Block(IMongoDatabase db, IClientSessionHandle tx, Dictionary<string, Doc> people,
        string actor, string target, string[] ids, bool block, CancellationToken token)
    {
        if (!people.TryGetValue(actor, out var owner)) throw Reject(404);
        var peer = people.GetValueOrDefault(target);
        var existing = BlockedIds(owner).Contains(target);
        if (block && !existing && (peer == null || owner.GetValue("workspaceGroupId", BsonNull.Value) != peer.GetValue("workspaceGroupId", BsonNull.Value))) throw Reject(404);
        int? pending = null;
        if (existing || block)
        {
            var stamp = Iso();
            var query = LiveAccess().Add("leftUserId", ids[0]).Add("rightUserId", ids[1]).Add("eventId", new Doc("$exists", false));
            var rooms = db.Table("chats");
            foreach (var row in await db.Table("chatAccess").Find(tx, query).ToListAsync(token))
            {
                if (row.Text("groupChatId") != "" && row.Text("status") == "approved") continue;
                if (row.Text("groupChatId") == "")
                {
                    var pair = new Doc("memberIds", new Doc { { "$all", new BsonArray(ids) }, { "$size", 2 } });
                    var match = new Doc { { "archivedAtIso", BsonNull.Value }, { "contactGroup", new Doc("$ne", true) },
                        { "channelType", "contact" }, { "$or", new BsonArray { new Doc("id", InvitationId(row)), pair } } };
                    await rooms.UpdateManyAsync(tx, new Doc(match.Elements).Add("ownerUserId", target).Add("memberIds", actor),
                        Remove(actor).Add("$set", new Doc { { "title", "" }, { "avatar", "" }, { "lastSenderId", "" } }));
                    var copies = await rooms.Find(tx, match.Add("ownerUserId", actor))
                        .Project<Doc>(new Doc {
                            { "ownerUserId", 1 }, { "channelType", 1 }, { "id", 1 }, { "lastMessage", 1 }, { "lastMessageId", 1 }
                        }).ToListAsync(token);
                    foreach (var room in copies) await Archive(db, tx, room, stamp);
                }
                pending = await Retire(db, tx, row, actor, stamp, token) ?? pending;
            }
        }
        var hidden = owner.List("blockedUserIds");
        if (existing != block)
        {
            var matches = new BsonArray(hidden.OfType<BsonString>().Where(v => v.Value.Trim() == target));
            var update = block ? new Doc("$addToSet", new Doc("blockedUserIds", target)) : new Doc("$pull", new Doc("blockedUserIds", new Doc("$in", matches)));
            var saved = await db.Table("users").FindOneAndUpdateAsync(tx, new Doc("userId", actor), update,
                new FindOneAndUpdateOptions<Doc> { Projection = new Doc("blockedUserIds", 1), ReturnDocument = ReturnDocument.After }, token) ?? throw Reject(503);
            hidden = saved.List("blockedUserIds");
        }
        var hide = block || peer != null && BlockedIds(peer).Contains(actor);
        await Inbox.HideSender(db, tx, owner.Text("accountUserId") is { Length: > 0 } a ? a : actor, target, hide);
        await Inbox.HideSender(db, tx, peer.Text("accountUserId") is { Length: > 0 } b ? b : target, actor, hide);
        return (null, pending, hidden);
    }

    public static async Task<IResult> Leave(HttpContext ctx, string id)
    {
        var user = await Session.Identify(ctx);
        var actor = user.Text("accountUserId") is { Length: > 0 } account ? account : user.Text("userId");
        if (actor is "" or "anonymousUser") throw Reject(401);
        try { return await LeaveRoom(ctx, actor, id); }
        catch (MongoException) { throw Reject(503); }
    }

    static async Task<IResult> LeaveRoom(HttpContext ctx, string actor, string id)
    {
        var db = ctx.Db();
        using var session = await db.Client.StartSessionAsync(cancellationToken: ctx.RequestAborted);
        return await session.WithTransactionAsync(async (tx, token) =>
        {
            var rooms = db.Table("chats");
            var query = new Doc { { "id", id }, { "ownerUserId", actor }, { "channelType", "contact" }, { "memberIds", actor } };
            var room = await rooms.Find(tx, query).FirstOrDefaultAsync(token) ?? throw Reject(404);
            if (room.Text("archivedAtIso") == "")
            {
                var stamp = Iso();
                var keys = new BsonArray();
                foreach (var peer in room.List("memberIds").Concat(room.List("pendingMemberIds")).OfType<BsonString>())
                {
                    if (peer.Value == actor) continue;
                    string[] ids = [actor, peer.Value];
                    Array.Sort(ids, StringComparer.Ordinal);
                    var pair = Chats.PairId(ids);
                    keys.Add(pair);
                    if (room.Flag("contactGroup")) keys.Add(id + ":" + pair);
                }
                if (keys.Count > 0)
                    foreach (var row in await db.Table("chatAccess").Find(tx, LiveAccess().Add("_id", new Doc("$in", keys))).ToListAsync(token))
                        if (InvitationId(row) == id && (row.Text("status") != "pending" || row.Text("requestedBy") == actor))
                            await Retire(db, tx, row, actor, stamp, token);
                await rooms.UpdateManyAsync(tx, new Doc { { "id", id }, { "ownerUserId", new Doc("$ne", actor) },
                    { "memberIds", actor }, { "archivedAtIso", BsonNull.Value } }, Remove(actor));
                await Archive(db, tx, room, stamp);
            }
            var owner = await db.Table("users").Find(tx, new Doc("userId", actor)).Project<Doc>(new Doc("activities", 1)).FirstOrDefaultAsync(token) ?? throw Reject(503);
            var menu = Profile.Menu(owner);
            return Results.Json(new { chats = menu["chats"], chatCounters = menu["chat"] });
        }, cancellationToken: ctx.RequestAborted);
    }
}
