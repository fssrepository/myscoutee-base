using System.Security.Cryptography;
using System.Text;
using Microsoft.AspNetCore.WebUtilities;
using static MyScoutee.Jobs;
namespace MyScoutee;

public static class Purge
{
    static readonly Doc Policy = Doc.Parse(File.ReadAllText(Path.Combine(AppContext.BaseDirectory, "../../resources/accounts/erasure.json")));
    internal static int Days => int.TryParse(Env("USERS_ACCOUNT_PURGE_WINDOW_DAYS"), out var days) ? Math.Clamp(days, 1, 365) : 30;
    static Doc Matches(BsonArray fields, string uid) => new("$or", new BsonArray(fields.Select(k => new Doc(k.AsString, uid))));
    static async Task Enqueue(IMongoDatabase db, string uid, IEnumerable<string> refs, DateTime at)
    {
        var keys = new HashSet<string>();
        var owner = Assets.Segment(uid);
        if (owner.Length == 0) return;
        foreach (var value in refs)
        {
            if (!Uri.TryCreate(new Uri("http://localhost"), value, out var uri) || !(uri.AbsolutePath.EndsWith("/media/private") || uri.AbsolutePath.EndsWith("/media/public"))) continue;
            var key = QueryHelpers.ParseQuery(uri.Query).GetValueOrDefault("key").ToString();
            var parts = (key.StartsWith("public/demo/") ? key[12..] : key.StartsWith("private/") ? key[8..] : key).Split('/');
            if (parts.Length < 3 || parts[1] != owner || parts[0] is not ("images" or "audio" or "voice" or "documents")) continue;
            Assets.Validate(key);
            if (parts[0] == "images" && Policy.List("variants").Contains(parts[^1]))
            {
                foreach (var v in Policy.List("variants")) keys.Add(key[..(key.LastIndexOf('/') + 1)] + v.AsString);
            }
            else keys.Add(key);
        }
        if (keys.Count > 0) await db.Table("mediaDeletions").BulkWriteAsync(keys.Select(key => new UpdateOneModel<Doc>(
        new Doc("_id", Convert.ToHexStringLower(MD5.HashData(Encoding.UTF8.GetBytes("null\n" + key)))),
        new Doc("$setOnInsert", new Doc { { "key", key }, { "baseGroupId", BsonNull.Value }, { "status", "pending" }, { "attempts", 0 }, { "createdAt", at }, { "nextAttemptAt", at } }))
        { IsUpsert = true }), new BulkWriteOptions { IsOrdered = false });
    }
    internal static async Task RedactReplies(IMongoCollection<Doc> rows, Doc msg)
    {
        if (msg.Text("id") != "")
            await rows.UpdateManyAsync(new Doc("chatId", msg.Text("chatId")).Add("replyTo.id", msg.Text("id")),
                new Doc("$set", Policy.Object("deletedQuote"))
                    .Add("$unset", new Doc("replyTo.senderId", "").Add("replyTo.subjectUserId", "")));
    }

    internal static Doc HiddenPreview() => new Doc("$set", new Doc("lastMessage", "Message unavailable")
        .Add("lastSenderId", "")).Add("$unset", new Doc("lastSubjectUserId", ""));

    static async Task Chats(IMongoDatabase db, string uid, DateTime at)
    {
        uid = uid.Trim();
        if (uid == "") return;
        var rows = db.Table("chatMessages");
        var rooms = db.Table("chats");
        using var owners = await rooms.DistinctAsync<BsonValue>("id", Matches(
            new BsonArray { "ownerUserId", "memberIds", "lastSenderId", "lastSubjectUserId" }, uid));
        var owned = await owners.ToListAsync();
        using var participants = await rows.DistinctAsync<BsonValue>("chatId", Matches(new BsonArray {
            "messageSenderUserIds", "messageReadByUserIds", "messageReactionUserIds", "pollVoterUserIds"
        }, uid));
        var activity = await participants.ToListAsync();
        var ids = owned.Concat(activity).OfType<BsonString>().Select(v => v.Value.Trim()).Where(v => v != "").Distinct();
        using var sent = await rows.Find(new Doc("senderAvatar.id", uid)).Project<Doc>(new Doc { { "id", 1 }, { "chatId", 1 }, { "attachments", 1 }, { "deletedAtIso", 1 } }).ToCursorAsync();
        while (await sent.MoveNextAsync()) foreach (var msg in sent.Current)
        {
            await Enqueue(db, uid, msg.List("attachments").OfType<Doc>().SelectMany(a => new[] { a.Text("url"), a.Text("previewUrl") }), at);
            var deleted = Policy.Object("deletedMessage").DeepClone().AsBsonDocument;
            if (msg.Text("deletedAtIso") == "") { deleted["deletedAtIso"] = Stamp(at); deleted["deletedByUserId"] = uid; }
            await rows.UpdateOneAsync(new Doc { { "_id", msg["_id"] }, { "senderAvatar.id", uid } }, new Doc("$set", deleted));
            await RedactReplies(rows, msg);
        }
        using var polls = await rows.Find(new Doc("pollVoterUserIds", uid)).Project<Doc>(new Doc("attachments", 1)).ToCursorAsync();
        while (await polls.MoveNextAsync()) foreach (var msg in polls.Current)
        {
            var items = new BsonArray(msg.List("attachments").OfType<Doc>()
                .Select(item => Polls.RemoveVotes(item, voter => voter == uid)));
            var change = await rows.UpdateOneAsync(new Doc { { "_id", msg["_id"] }, { "attachments", msg.List("attachments") } }, new Doc { { "$set", new Doc("attachments", items) }, { "$pull", new Doc("pollVoterUserIds", uid) } });
            if (change.MatchedCount == 0) throw new InvalidOperationException("Poll changed");
        }
        await rows.UpdateManyAsync(Matches(new BsonArray { "messageReadByUserIds", "messageReactionUserIds", "readBy.id", "reactions.userId" }, uid), new Doc("$pull", new Doc { { "messageReadByUserIds", uid }, { "messageReactionUserIds", uid }, { "readBy", new Doc("id", uid) }, { "reactions", new Doc("userId", uid) } }));
        await rows.UpdateManyAsync(new Doc("pinnedByUserId", uid), new Doc("$set", new Doc { { "pinnedByUserId", "" }, { "pinnedAtIso", "" } }));
        await rows.UpdateManyAsync(new Doc("deletedByUserId", uid), new Doc("$set", new Doc("deletedByName", Policy.Object("deletedMessage").Text("deletedByName"))));
        await rooms.UpdateManyAsync(new Doc("memberIds", uid), new Doc("$pull", new Doc("memberIds", uid)));
        foreach (var id in ids)
        {
            var latest = await rows.Find(new Doc("chatId", id)).Sort(Messages.Order).FirstOrDefaultAsync();
            var fields = Messages.MessagePreview(latest ?? new Doc());
            fields.Remove("dateIso");
            await rooms.UpdateManyAsync(new Doc("id", id).Add("archivedAtIso", BsonNull.Value), new Doc("$set", fields));
            var archived = Matches(new BsonArray { "lastSenderId", "lastSubjectUserId" }, uid)
                .Add("id", id).Add("archivedAtIso", new Doc("$ne", BsonNull.Value));
            await rooms.UpdateManyAsync(archived, HiddenPreview());
        }
    }
    static async Task Clean(IMongoDatabase db, Doc u, DateTime at)
    {
        var uid = u.Text("userId");
        await Enqueue(db, uid, u.List("images").Where(v => v.IsString).Select(v => v.AsString), at);
        await Chats(db, uid, at);
        foreach (var e in Policy.Object("remove")) await db.Table(e.Name).DeleteManyAsync(Matches(e.Value.AsBsonArray, uid));
        foreach (var e in Policy.Object("anonymize")) foreach (var field in e.Value.AsBsonArray) await db.Table(e.Name).UpdateManyAsync(new Doc(field.AsString, uid), new Doc("$set", new Doc(field.AsString, "deleted-user")));
        await db.Table("userNotifications").UpdateManyAsync(Matches(Policy.List("senderFields"), uid), new Doc("$set", Policy.Object("redactedNotification")));
    }
    public static async Task<int> Accounts(IMongoDatabase db, bool demo, DateTime at)
    {
        var ts = Stamp(at); var jobs = db.Table("accountPurgeJobs"); var users = db.Table("users"); var count = 0;
        var due = new Doc { { "baseGroupId", BsonNull.Value }, { "$or", new BsonArray { new Doc("status", "pending"), new Doc { { "status", "failed" }, { "nextRetryAtIso", new Doc("$lte", ts) } }, new Doc { { "status", "running" }, { "lockedUntilIso", new Doc("$lte", ts) } } } } };
        var scope = new Doc { { "profileStatus", new Doc("$in", new BsonArray { "deleted", "onboarding" }) }, { "deletedAtIso", new Doc { { "$gt", "" }, { "$lte", Stamp(at.AddDays(-Days)) } } } };
        using var expired = await users.Find(scope).Project<Doc>(new Doc("userId", 1)).ToCursorAsync();
        while (await expired.MoveNextAsync()) foreach (var user in expired.Current)
        {
            var uid = user.Text("userId"); if (uid == "") continue;
            var hash = Convert.ToHexStringLower(SHA256.HashData(Encoding.UTF8.GetBytes("account-purge:" + uid)));
            await jobs.UpdateOneAsync(new Doc("userId", uid), new Doc("$setOnInsert", new Doc { { "baseGroupId", BsonNull.Value }, { "userHash", hash }, { "status", "pending" }, { "stage", "queued" }, { "retryCount", 0 }, { "createdDate", ts }, { "updatedDate", ts } }), new UpdateOptions { IsUpsert = true });
        }
        using var pending = await jobs.Find(due).ToCursorAsync();
        while (await pending.MoveNextAsync()) foreach (var p in pending.Current)
        {
            var uid = p.Text("userId"); if (uid == "" || p.List("ownedEventIds").Count > 0 || p.List("ownedAssetIds").Count > 0) continue;
            var locked = Stamp(DateTime.UtcNow.AddMinutes(30));
            var owner = new Doc { { "_id", p["_id"] }, { "userId", uid }, { "status", "running" }, { "lockedUntilIso", locked } };
            var filter = due.DeepClone().AsBsonDocument; filter["_id"] = p["_id"]; filter["userId"] = uid;
            var job = await jobs.FindOneAndUpdateAsync(filter, new Doc { { "$set", new Doc { { "status", "running" }, { "lockedUntilIso", locked }, { "startedAtIso", p.Text("startedAtIso") == "" ? ts : p.Text("startedAtIso") }, { "stage", "start" }, { "updatedDate", ts } } }, { "$unset", new Doc { { "nextRetryAtIso", "" }, { "lastError", "" } } } });
            if (job == null) continue;
            try
            {
                var u = await users.Find(new Doc("userId", uid)).Project<Doc>(new Doc { { "userId", 1 }, { "profileStatus", 1 }, { "deletedAtIso", 1 }, { "images", 1 }, { "accountPurgePendingCounterTracked", 1 } }).FirstOrDefaultAsync();
                if (u != null)
                {
                    var match = new Doc { { "_id", u["_id"] }, { "userId", uid }, { "profileStatus", u.Text("profileStatus") }, { "deletedAtIso", u.Text("deletedAtIso") } };
                    if (!await users.Find(new Doc("$and", new BsonArray { scope, match })).AnyAsync())
                    {
                        await jobs.UpdateOneAsync(owner, new Doc { { "$set", new Doc { { "status", "pending" }, { "stage", "queued" } } }, { "$unset", new Doc("lockedUntilIso", "") } }); continue;
                    }
                    await Clean(db, u, at);
                    if ((await users.DeleteOneAsync(match)).DeletedCount == 0) throw new InvalidOperationException("Account changed");
                    if (u.Flag("accountPurgePendingCounterTracked")) await Lifecycle.AdjustPending(db, -1, ts);
                    count++;
                }
                var end = Iso();
                await jobs.UpdateOneAsync(owner, new Doc { { "$set", new Doc { { "status", "completed" }, { "stage", "completed" }, { "ownedEventIds", new BsonArray() }, { "ownedAssetIds", new BsonArray() }, { "completedAtIso", end }, { "updatedDate", end } } }, { "$unset", new Doc { { "userId", "" }, { "lockedUntilIso", "" }, { "nextRetryAtIso", "" }, { "lastError", "" } } } });
            }
            catch (Exception e)
            {
                var retry = job.CountOf("retryCount") + 1;
                await jobs.UpdateOneAsync(owner, new Doc { { "$set", new Doc { { "status", "failed" }, { "retryCount", retry }, { "nextRetryAtIso", Stamp(DateTime.UtcNow.AddMinutes(Math.Min(1440, 15 << Math.Min(retry - 1, 7)))) }, { "lastError", e.GetType().Name }, { "updatedDate", Iso() } } }, { "$unset", new Doc("lockedUntilIso", "") } });
            }
        }
        return count;
    }
}
