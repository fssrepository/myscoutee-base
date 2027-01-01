using System.Globalization;
namespace MyScoutee;

public static partial class ChatAccess
{
    static Doc? Decision(Doc? current, string actor, Doc command, string group)
    {
        var action = command.Text("action");
        if (action == "request" && group != "") throw Reject(400);
        if (current.Text("eventId") != "") throw Reject(409);
        if (action == "request")
        {
            if (current != null && current.Text("status") is not ("rejected" or "archived")) return null;
            var message = command.Text("message");
            if (message.Length > 160) throw Reject(400);
            var request = new Doc { { "requestedBy", actor }, { "status", "pending" }, { "requestedAtIso", Iso() } };
            if (message != "") request["message"] = message;
            return request;
        }
        if (action is not ("approve" or "reject")) throw Reject(400);
        if (current == null || current.Text("requestedBy") == actor || current.Text("groupChatId") != group) throw Reject(403);
        var status = action == "approve" ? "approved" : "rejected";
        if (current.Text("status") == status) return null;
        if (current.Text("status") != "pending" || current.GetValue("version", BsonNull.Value) is not { IsNumeric: true } version ||
            command.GetValue("version", BsonNull.Value) is not { IsNumeric: true } expected || version.ToInt64() != expected.ToInt64()) throw Reject(409);
        var result = current.DeepClone().AsBsonDocument;
        result["status"] = status;
        result["decidedAtIso"] = Iso();
        return result;
    }

    internal static string MessageTime(string sent) => DateTimeOffset.Parse(sent, CultureInfo.InvariantCulture)
        .UtcDateTime.ToString("h:mm tt", CultureInfo.InvariantCulture);

    internal static Doc RoomKey(string owner, string id) => new("_id", "chat-owner-copy:" + NameUuid(owner + "|" + id));

    static async Task ApplyInvitation(IMongoDatabase db, IClientSessionHandle session, Doc row, Dictionary<string, Doc> people)
    {
        string creator = row.Text("requestedBy");
        string[] ids = [row.Text("leftUserId"), row.Text("rightUserId")];
        var peer = ids[0] == creator ? ids[1] : ids[0];
        var pending = row.Text("status") == "pending";
        var id = row.Text("groupChatId") is { Length: > 0 } groupId ? groupId : Chats.RequestRoomId(ids, row["version"].ToInt64(), pending);
        var rooms = db.Table("chats");
        var sent = row.Text("requestedAtIso");
        var fields = new Doc {
            { "id", id }, { "channelType", "contact" }, { "unread", 0 }, { "revision", 1L },
            { "dateIso", sent }, { "lastMessage", "" }, { "lastSenderId", "" }, { "contactGroup", false }
        };
        var key = RoomKey(creator, id);
        var upsert = new UpdateOptions { IsUpsert = true };
        if (pending)
        {
            fields["ownerUserId"] = creator;
            fields["memberIds"] = new BsonArray { creator };
            fields["createdBy"] = creator;
            fields["createdAtIso"] = sent;
            fields["title"] = people[peer].Text("name");
            fields["avatar"] = people[peer].Text("initials");
            if (row.Text("message") != "")
            {
                var mid = id + "-request";
                var sender = people[creator];
                var msg = new Doc {
                    { "chatId", id }, { "id", mid }, { "clientId", "" },
                    { "sender", sender.Text("name") is { Length: > 0 } name ? name : creator }, { "senderAvatar", Chats.Avatar(sender) },
                    { "sentAtIso", sent }, { "time", MessageTime(sent) },
                    { "text", row["message"] }, { "mine", false }, { "reactions", new BsonArray() }, { "readBy", new BsonArray() },
                    { "attachments", new BsonArray() }, { "messageSenderUserIds", new BsonArray { creator } }, { "messageReadByUserIds", new BsonArray() }
                };
                await db.Table("chatMessages").UpdateOneAsync(session, new Doc("_id", $"chat-message:{id}:{mid}"), new Doc("$setOnInsert", msg), upsert);
                fields["lastMessageId"] = mid;
                fields["lastSenderId"] = creator;
                fields["lastMessage"] = row["message"];
            }
            await rooms.UpdateOneAsync(session, key, new Doc { { "$setOnInsert", fields }, { "$addToSet", new Doc("pendingMemberIds", peer) } }, upsert);
            return;
        }
        var active = new Doc { { "id", id }, { "archivedAtIso", BsonNull.Value } };
        var remove = new Doc("$pull", new Doc("pendingMemberIds", peer));
        if (row.Text("status") == "rejected")
        {
            await rooms.UpdateManyAsync(session, new Doc(active.Elements).Add("pendingMemberIds", peer), remove);
            return;
        }
        var update = new Doc { { "$addToSet", new Doc("memberIds", peer) }, { "$inc", new Doc("revision", 1) } };
        update.Merge(remove);
        var room = await rooms.FindOneAndUpdateAsync(session, key.Add("archivedAtIso", BsonNull.Value).Add("channelType", "contact"),
            update, new FindOneAndUpdateOptions<Doc> { ReturnDocument = ReturnDocument.After }) ?? throw Reject(409);
        bool group = room.Flag("contactGroup") || row.Text("groupChatId") != "";
        var idsInRoom = room.List("memberIds");
        if (group)
        {
            var copies = await rooms.Find(session, active).Project<Doc>(new Doc("memberIds", 1)).ToListAsync();
            idsInRoom = new BsonArray(idsInRoom.Concat(copies.SelectMany(copy => copy.List("memberIds")))
                .OfType<BsonString>().Select(value => value.Value.Trim()).Where(value => value != "").Distinct());
        }
        if (group || idsInRoom.Count > 2)
        {
            var excluded = BlockedIds(people[peer]).ToHashSet();
            var members = await db.Table("users").Find(session, new Doc("userId", new Doc("$in", idsInRoom)))
                .Project<Doc>(new Doc { { "userId", 1 }, { "blockedUserIds", 1 } }).ToListAsync();
            if (members.Any(u => excluded.Contains(u.Text("userId")) || BlockedIds(u).Contains(peer))) throw Reject(409);
            if (group && !room.Flag("contactGroup"))
            {
                var creation = new Doc { { "contactGroup", true }, { "groupCreatedBy", creator }, { "groupCreatedAtIso", row["decidedAtIso"] } };
                await rooms.UpdateManyAsync(session, new Doc(active.Elements).Add("contactGroup", new Doc("$ne", true)), new Doc("$set", creation));
                room.Merge(creation, true);
            }
        }
        var state = new Doc { { "memberIds", idsInRoom }, { "invitedByUserId", creator }, { "invitedAtIso", sent } };
        foreach (var k in new[] { "dateIso", "lastMessageId", "lastMessage", "lastSenderId", "lastSubjectUserId" }) state[k] = room.Text(k);
        if (group) state["pendingMemberIds"] = room.List("pendingMemberIds");
        fields.Merge(state, true);
        fields["contactGroup"] = group;
        fields["ownerUserId"] = peer;
        fields["title"] = people[creator].Text("name");
        fields["avatar"] = people[creator].Text("initials");
        foreach (var k in new[] { "createdBy", "createdAtIso", "groupCreatedBy", "groupCreatedAtIso" })
            if (room.Text(k) != "") fields[k] = room.Text(k);
        var target = RoomKey(peer, id);
        var saved = await rooms.UpdateOneAsync(session, target, new Doc("$setOnInsert", fields), upsert);
        if (group)
        {
            if (saved.MatchedCount > 0)
                await rooms.UpdateOneAsync(session, target.Add("archivedAtIso", new Doc("$ne", BsonNull.Value)), new Doc {
                    { "$set", state }, { "$unset", new Doc("archivedAtIso", "") }, { "$inc", new Doc("revision", 1) }
                });
            var missing = new Doc("$not", new Doc("$all", idsInRoom));
            await rooms.UpdateManyAsync(session, new Doc(active.Elements).Add("memberIds", missing), new Doc {
                { "$set", new Doc("contactGroup", true) },
                { "$addToSet", new Doc("memberIds", new Doc("$each", idsInRoom)) }, { "$inc", new Doc("revision", 1) }
            });
            await rooms.UpdateManyAsync(session, new Doc(active.Elements).Add("pendingMemberIds", peer), remove);
        }
    }

    static async Task<int> Pending(IMongoCollection<Doc> users, IClientSessionHandle tx, string uid, int delta, CancellationToken token)
    {
        var next = new Doc("$add", new BsonArray { new Doc("$ifNull", new BsonArray { "$contactRequestsPending", 0 }), delta });
        PipelineDefinition<Doc, Doc> pipeline = new Doc[] { new("$set", new Doc("contactRequestsPending", new Doc("$max", new BsonArray { 0, next }))) };
        var updated = await users.FindOneAndUpdateAsync(tx, new Doc("userId", uid), Builders<Doc>.Update.Pipeline(pipeline),
            new FindOneAndUpdateOptions<Doc> { Projection = new Doc { { "_id", 0 }, { "contactRequestsPending", 1 } }, ReturnDocument = ReturnDocument.After }, token);
        if (updated == null) throw Reject(503);
        return updated.CountOf("contactRequestsPending");
    }

    static async Task<(string? group, int? count, BsonArray? blocked)> Change(HttpContext ctx, string actor, string target, Doc command)
    {
        if (target == "" || target == actor) throw Reject(404);
        foreach (var field in new[] { "action", "message", "groupChatId" })
            if (command.GetValue(field, BsonNull.Value) is not (BsonString or BsonNull)) throw Reject(400);
        if (command.GetValue("version", BsonNull.Value) is not (BsonInt32 or BsonInt64 or BsonNull)) throw Reject(400);
        var db = ctx.Db();
        string[] ids = [actor, target];
        Array.Sort(ids, StringComparer.Ordinal);
        var group = command.Text("groupChatId");
        var pair = (group == "" ? "" : group + ":") + Chats.PairId(ids);
        try
        {
            using var session = await db.Client.StartSessionAsync(cancellationToken: ctx.RequestAborted);
            return await session.WithTransactionAsync<(string?, int?, BsonArray?)>(async (tx, token) =>
            {
                var users = db.Table("users");
                var people = (await users.Find(tx, new Doc("userId", new Doc("$in", new BsonArray(ids))))
                    .Project<Doc>(new Doc { { "userId", 1 }, { "accountUserId", 1 }, { "profileStatus", 1 }, { "deletedAtIso", 1 }, { "workspaceGroupId", 1 },
                        { "blockedUserIds", 1 }, { "name", 1 }, { "gender", 1 }, { "initials", 1 } }).ToListAsync(token))
                    .ToDictionary(u => u.Text("userId"));
                if (command.GetValue("action", BsonNull.Value) is BsonString { Value: "block" or "unblock" })
                    return await Block(db, tx, people, actor, target, ids, command.Text("action") == "block", token);
                if (people.Count != 2 || !Available(people[actor], people[target])) throw Reject(404);
                var access = db.Table("chatAccess");
                var key = new Doc("_id", pair);
                var row = await access.Find(tx, key).FirstOrDefaultAsync(token);
                var draft = Decision(row, actor, command, group);
                int? count = null;
                if (draft != null)
                {
                    if (row != null && (!row.GetValue("version", BsonNull.Value).IsNumeric || row["version"].ToInt64() == long.MaxValue)) throw Reject(409);
                    draft["_id"] = pair;
                    draft["leftUserId"] = ids[0];
                    draft["rightUserId"] = ids[1];
                    draft["version"] = row == null ? 0L : row["version"].ToInt64() + 1;
                    if (row == null) await access.InsertOneAsync(tx, draft, cancellationToken: token);
                    else if ((await access.ReplaceOneAsync(tx, key.Add("version", row["version"]), draft, cancellationToken: token)).MatchedCount != 1) throw Reject(409);
                    row = draft;
                    await ApplyInvitation(db, tx, row, people);
                    await ChatAlerts.NotifyAccess(ctx, tx, row, actor, people[target]);
                    var pending = row.Text("status") == "pending";
                    var result = await Pending(users, tx, pending ? target : actor, pending ? 1 : -1, token);
                    if (!pending) count = result;
                }
                return (command.Text("action") == "reject" ? null : group, count, null);
            }, cancellationToken: ctx.RequestAborted);
        }
        catch (MongoWriteException error) when (error.WriteError.Code == 11000) { throw Reject(409); }
        catch (MongoException) { throw Reject(503); }
    }
}
