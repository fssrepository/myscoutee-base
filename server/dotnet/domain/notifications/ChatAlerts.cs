using System.Text;
using System.Security.Cryptography;
using StackExchange.Redis;
namespace MyScoutee;

public static class ChatAlerts
{
    static Task<string[]> Presence(HttpContext ctx, string id, string op, params string[] args) =>
        RoomPresence(ctx.Databases().Redis.GetDatabase(), ctx.IsDemo(), id, op, args);

    internal static async Task<string[]> RoomPresence(IDatabase redis, bool demo, string id, string op, params string[] args)
    {
        RedisKey key = "activities:chat:presence:" + (demo ? "demo:" : "real:") + id;
        if (op == "leave")
        {
            await redis.SortedSetRemoveAsync(key, args[0] + ":" + args[1]);
            return [];
        }
        var now = (long)(await redis.ExecuteAsync("TIME"))[0];
        var tx = redis.CreateTransaction();
        var cleanup = tx.SortedSetRemoveRangeByScoreAsync(key, double.NegativeInfinity, now);
        if (op == "join")
        {
            var add = tx.SortedSetAddAsync(key, args[0] + ":" + args[1], now + 90);
            var expire = tx.KeyExpireAsync(key, TimeSpan.FromSeconds(100));
            await tx.ExecuteAsync();
            await Task.WhenAll(cleanup, add, expire);
            return [];
        }
        var sockets = tx.SortedSetRangeByRankAsync(key);
        await tx.ExecuteAsync();
        await cleanup;
        var online = (await sockets).Select(entry => entry.ToString()).Where(entry => entry.Length >= 37)
            .Select(entry => entry[..^37]).ToHashSet();
        return args.Where(uid => !online.Contains(uid)).ToArray();
    }
    public static Task Track(HttpContext ctx, string id, string uid, CancellationToken cancel) =>
        TrackPresence(ctx, id, uid, cancel, TimeProvider.System);

    static async Task TrackPresence(HttpContext ctx, string id, string uid, CancellationToken cancel, TimeProvider clock)
    {
        var socket = Guid.NewGuid().ToString();
        try
        {
            while (!cancel.IsCancellationRequested)
            {
                try { await Presence(ctx, id, "join", uid, socket); } catch (RedisException) { }
                await Task.Delay(TimeSpan.FromSeconds(30), clock, cancel);
            }
        }
        catch (OperationCanceledException) when (cancel.IsCancellationRequested) { }
        finally { try { await Presence(ctx, id, "leave", uid, socket); } catch (RedisException) { } }
    }
    internal static string Digest(string value) => Convert.ToHexStringLower(SHA256.HashData(Encoding.UTF8.GetBytes(value)));
    internal static IEnumerable<(string Id, string Token)> Devices(Doc user)
    {
        var location = user.Object("locationCoordinates");
        if (!new[] { "latitude", "longitude" }.All(k => location.GetValue(k, BsonNull.Value) switch
        {
            BsonInt32 or BsonInt64 => true,
            BsonDouble value => double.IsFinite(value.Value),
            _ => false
        })) yield break;
        foreach (var d in user.List("devices").OfType<Doc>())
        {
            if (!d.Flag("notificationsEnabled")) continue;
            var token = MyScoutee.Devices.Address(d);
            if (token != "" && d.Text("platform") == "ios-native") token = "ios:" + token;
            if (token != "") yield return (d.Text("deviceId"), token);
        }
    }
    internal static Doc NotificationBrand(Doc brand) => new()
    {
        { "productName", brand.Text("productName") }, { "productLogoUrl", brand.Text("logoUrl") },
        { "productBrandingRevision", brand.CountOf("revision").ToString() }
    };

    internal static Doc DeliveryDevices(Doc user, bool firebase, bool huawei)
    {
        var devices = new Doc();
        foreach (var (id, token) in Devices(user))
            if (id != "" && (token.StartsWith("hms:", StringComparison.Ordinal) ? huawei : firebase))
                devices[id] = Digest(token);
        return devices;
    }

    static string QueryValue(string value) => Uri.EscapeDataString(value).Replace("%20", "+");

    public static async Task Notify(HttpContext ctx, string cid, List<Doc> copies, View v)
    {
        string Field(string k) => (v.GetValueOrDefault(k)?.ToString() ?? "").Trim();
        var sender = Field("senderId");
        var members = copies.SelectMany(c => ChatAccess.ProfileStrings(c, "memberIds").Append(c.Text("ownerUserId"))).Where(id => id != "" && id != sender).Distinct().ToArray();
        if (members.Length == 0 || Field("senderGender").Equals("system", StringComparison.OrdinalIgnoreCase)) return;
        var ids = await Presence(ctx, cid, "offline", members);
        if (ids.Length == 0) return;
        var db = ctx.Db();
        var settings = await Settings(ctx, ids, sender);
        ids = settings.snapshot.Names.ToArray();
        if (ids.Length == 0) return;
        var brand = settings.brand;
        var name = Field("senderName");
        var mid = Field("id");
        var ts = Field("sentAtIso");
        var content = Field("text");
        var title = copies[0].Text("title");
        if (title == "") title = name == "" ? "Chat" : name;
        var preview = content.Length > 140 ? Encoding.UTF8.GetString(Encoding.UTF8.GetBytes(content[..137])) + "..." : content;
        var body = preview != ""
            ? (name == "" ? preview : name + ": " + preview)
            : (name == "" ? "New chat message" : name + " sent a message.");
        var url = "/game?chatId=" + QueryValue(cid) + "&messageId=" + QueryValue(mid);
        var logo = brand.Text("logoUrl"); var icon = Field("senderImageUrl") == "" ? logo : Field("senderImageUrl");
        var payload = new Doc(NotificationBrand(brand)) { { "chatId", cid }, { "messageId", mid }, { "senderId", sender }, { "senderName", name }, { "chatTitle", title }, { "text", content }, { "notification_title_key", "notification.kind.chat-message.title" }, { "notification_message_key", "notification.kind.chat-message.message" }, { "type", "chat-message" }, { "title", title }, { "body", body }, { "url", url }, { "tag", "chat-" + cid }, { "icon", icon }, { "badge", logo } };
        if (settings.space != "") payload["workspaceGroupId"] = settings.space;
        if (Chats.ChatInstant(ts) is string instant)
        {
            var millis = DateTimeOffset.Parse(instant[..23] + "Z", System.Globalization.CultureInfo.InvariantCulture).ToUnixTimeMilliseconds();
            if (millis > 0) payload["timestampMillis"] = millis.ToString();
        }
        await Store(db, settings, ids, sender, cid, Jobs.Stamp(DateTime.UtcNow), payload);
    }

    static IFindFluent<Doc, Doc> Find(IMongoCollection<Doc> collection, Doc filter, IClientSessionHandle? tx) =>
        tx == null ? collection.Find(filter) : collection.Find(tx, filter);

    internal static async Task<Dictionary<string, Doc>> DeliveryUsers(IMongoDatabase db, string[] ids, string sender,
        bool devices = true, IClientSessionHandle? tx = null)
    {
        var fields = new Doc { { "userId", 1 }, { "accountUserId", 1 }, { "workspaceGroupId", 1 }, { "blockedUserIds", 1 } };
        if (devices) fields.Add("devices", 1).Add("locationCoordinates", 1);
        var lookup = new BsonArray(ids);
        if (sender != "") lookup.Add(sender);
        var users = (await Find(db.Table("users"), new Doc("userId", new Doc("$in", lookup)), tx)
            .Project<Doc>(fields).ToListAsync()).ToDictionary(u => u.Text("userId"));
        var hidden = users.TryGetValue(sender, out var from) ? ChatAccess.BlockedIds(from).ToHashSet() : [];
        return ids.Where(id => !hidden.Contains(id) && users.TryGetValue(id, out var user) && !ChatAccess.BlockedIds(user).Contains(sender))
            .Distinct().ToDictionary(id => id, id => users[id]);
    }

    static async Task<(Doc brand, Doc snapshot, bool enabled, string space)> Settings(HttpContext ctx, string[] ids, string sender = "", IClientSessionHandle? tx = null)
    {
        var db = ctx.Db();
        var cfg = await Find(db.Table("deploymentConfigurations"), new Doc("_id", "deployment-configuration"), tx).Project<Doc>(new Doc { { "branding", 1 }, { "firebase.active", 1 } }).FirstOrDefaultAsync();
        var brand = cfg.Object("branding");
        var firebase = !ctx.IsDemo() && (cfg.Object("firebase").Flag("active") || Credentials.FirebaseEnabled);
        var huawei = !ctx.IsDemo() && Delivery.HuaweiCredentials() != null;
        var enabled = firebase || huawei;
        Dictionary<string, Doc> profiles = sender != "" || enabled ? await DeliveryUsers(db, ids, sender, enabled, tx) : [];
        if (sender != "") ids = profiles.Values.Select(u => u.Text("accountUserId") is { Length: > 0 } a ? a : u.Text("userId")).Distinct().ToArray();
        var spaces = profiles.Values.Select(u => u.Text("workspaceGroupId")).Where(id => id != "").Distinct().ToArray();
        var snapshot = new Doc();
        foreach (var id in ids) snapshot[id] = new Doc();
        if (enabled)
        {
            var missing = ids.Except(profiles.Keys).ToArray();
            if (missing.Length > 0)
                foreach (var (id, account) in await DeliveryUsers(db, missing, sender, tx: tx)) profiles[id] = account;
            foreach (var u in profiles.Values)
            {
                if (!snapshot.Contains(u.Text("userId"))) continue;
                snapshot[u.Text("userId")] = DeliveryDevices(u, firebase, huawei);
            }
        }
        return (brand, snapshot, enabled, spaces.Length == 1 ? spaces[0] : "");
    }

    internal static async Task NotifyAccess(HttpContext ctx, IClientSessionHandle tx, Doc row, string actor, Doc peer)
    {
        string[] ids = [peer.Text("accountUserId") is { Length: > 0 } account ? account : peer.Text("userId")];
        var settings = await Settings(ctx, ids, tx: tx);
        var brand = settings.brand;
        var logo = brand.Text("logoUrl");
        var pair = row.Text("_id");
        var version = row["version"].ToInt64();
        var kind = "contact-chat-" + (row.Text("status") == "pending" ? "requested" : row.Text("status"));
        var key = "notification.kind." + kind;
        var token = "contact-access:" + Digest(pair + "@" + (version == 0 ? "null" : (version - 1).ToString()));
        var space = peer.Text("workspaceGroupId");
        var operation = "operation:" + Digest(space == "" ? token : space + ":" + token);
        var payload = new Doc(NotificationBrand(brand)) {
            { "type", kind }, { "entityType", "contact" }, { "entityId", pair }, { "recipientScope", "users" },
            { "notification_title_key", key + ".title" }, { "notification_message_key", key + ".message" },
            { "senderUserId", actor }, { "contactUserId", actor }, { "requestVersion", version.ToString() },
            { "title", brand.Text("productName") is { Length: > 0 } title ? title : "MyScoutee" }, { "body", key + ".message" },
            { "url", "/game" }, { "icon", logo }, { "badge", logo }, { "tag", kind + "-" + pair }
        };
        if (space != "") payload["workspaceGroupId"] = space;
        var ts = row.Text("decidedAtIso") is { Length: > 0 } stamp ? stamp : row.Text("requestedAtIso");
        await Store(ctx.Db(), settings, ids, actor, pair, ts, payload, tx, operation);
    }

    static async Task<Doc?> MergePending(IMongoCollection<Doc> rows, string collapse, int threshold,
        string[] ids, Doc snapshot, string sender, string now)
    {
        var window = Delivery.Parameter("COLLAPSE_WINDOW_SECONDS", 300, 0, 86400);
        var since = Jobs.Stamp(DateTime.UtcNow.AddSeconds(-window));
        var match = new Doc("collapseKey", collapse).Add("status", "pending").Add("createdDate", new Doc("$gte", since));
        var old = await rows.Find(match).Sort(new Doc("createdDate", 1)).FirstOrDefaultAsync();
        if (old == null) return null;
        var retry = old.Text("nextRetryAt");
        var fields = new Doc {
            { "updatedDate", now }, { "updatedUser", new Doc("$literal", sender) }, { "pendingCounterTracked", true },
            { "nextRetryAt", retry == "" ? now : retry },
            { "recipientUserIds", new Doc("$setUnion", new BsonArray {
                new Doc("$ifNull", new BsonArray { "$recipientUserIds", new BsonArray() }), new Doc("$literal", new BsonArray(ids))
            }) }
        };
        if (!old.GetValue("firebaseDeliveryRequested", BsonNull.Value).IsBsonNull)
        {
            var extra = new Doc(snapshot.Elements);
            foreach (var id in ChatAccess.ProfileStrings(old, "recipientUserIds")) extra.Remove(id);
            fields.Add("firebaseDevices", new Doc("$mergeObjects", new BsonArray {
                new Doc("$literal", extra), new Doc("$ifNull", new BsonArray { "$firebaseDevices", new Doc() })
            }));
        }
        var stages = new List<Doc> { new Doc("$set", fields) };
        if (old.Text("deliveryStrategy") != "topic")
        {
            var enough = new Doc("$gte", new BsonArray { new Doc("$size", "$recipientUserIds"), threshold });
            var strategy = new Doc("$cond", new BsonArray { enough, "multicast", "direct" });
            stages.Add(new Doc("$set", new Doc("deliveryStrategy", strategy)));
        }
        PipelineDefinition<Doc, Doc> pipeline = stages.ToArray();
        return await rows.FindOneAndUpdateAsync(new Doc("_id", old["_id"]).Add("status", "pending"),
            Builders<Doc>.Update.Pipeline(pipeline), new FindOneAndUpdateOptions<Doc> { ReturnDocument = ReturnDocument.After });
    }

    static async Task Store(IMongoDatabase db, (Doc brand, Doc snapshot, bool enabled, string space) settings,
        string[] ids, string sender, string cid, string ts, Doc payload, IClientSessionHandle? tx = null, string? operation = null)
    {
        var kind = payload.Text("type");
        var entity = payload.Text("entityType") is { Length: > 0 } value ? value : "chat";
        var scope = payload.Text("recipientScope") is { Length: > 0 } users ? users : "chat-members";
        var title = payload.Text("title");
        var body = payload.Text("body");
        var url = payload.Text("url");
        var space = payload.Text("workspaceGroupId");
        if (space != "")
        {
            url += (url.Contains('?') ? "&" : "?") + "workspaceGroupId=" + QueryValue(space);
            payload["url"] = url;
        }
        var hash = Digest(string.Join("\n", payload.Names.Order(StringComparer.Ordinal).Select(k => k + "=" + payload.Text(k))));
        var common = new Doc { { "payload", payload }, { "title", title }, { "createdDate", ts }, { "updatedDate", ts }, { "createdUser", sender }, { "updatedUser", sender } };
        var rows = db.Table("notificationOutbox");
        var threshold = Delivery.Parameter("MULTICAST_THRESHOLD", 3, 1, 1000);
        var collapse = operation ?? "chat-message:chat:" + cid + ":chat-members:" + hash;
        var merged = operation == null ? await MergePending(rows, collapse, threshold, ids, settings.snapshot, sender, ts) : null;
        BsonValue oid;
        string sync;
        if (merged != null)
        {
            oid = merged["_id"];
            sync = merged.Text("syncKey");
            if (sync == "") sync = oid.ToString()!;
        }
        else
        {
            oid = operation == null ? new BsonObjectId(ObjectId.GenerateNewId()) : new BsonString(operation);
            sync = operation ?? Guid.NewGuid().ToString();
            var outbox = new Doc {
                { "_id", oid }, { "syncKey", sync }, { "notificationType", kind }, { "entityType", entity }, { "entityId", cid },
                { "recipientScope", scope }, { "recipientUserIds", new BsonArray(ids) }, { "deliveryStrategy", ids.Length >= threshold ? "multicast" : "direct" },
                { "firebaseDevices", settings.snapshot }, { "firebaseDeliveryRequested", settings.enabled }, { "body", body }, { "clickUrl", url },
                { "iconUrl", payload["icon"] }, { "badgeUrl", payload["badge"] }, { "tag", payload["tag"] }, { "payloadHash", hash },
                { "collapseKey", collapse }, { "status", "pending" },
                { "pendingCounterTracked", true }, { "retryCount", 0 }, { "nextRetryAt", ts }, { "tokenSuccessCount", 0 }, { "tokenFailureCount", 0 }
            }.Merge(common);
            if (tx == null) await rows.InsertOneAsync(outbox);
            else await rows.InsertOneAsync(tx, outbox);
        }
        var updates = ids.Select(uid => new UpdateOneModel<Doc>(new Doc("syncKey", sync + ":" + uid),
            new Doc("$setOnInsert", new Doc {
                { "outboxId", oid.ToString() }, { "recipientUserId", uid }, { "kind", kind }, { "category", "chat" },
                { "message", body }, { "sourceType", entity }, { "sourceId", cid }, { "actionPath", url },
                { "senderUserId", sender }, { "revision", 1 }, { "occurrenceCount", 1 }
            }.Merge(common))) { IsUpsert = true });
        var bulk = new BulkWriteOptions { IsOrdered = false };
        var inbox = db.Table("userNotifications");
        var result = tx == null
            ? await inbox.BulkWriteAsync(updates, bulk)
            : await inbox.BulkWriteAsync(tx, updates, bulk);
        if (merged != null) ids = result.Upserts.Select(entry => ids[entry.Index]).ToArray();
        if (ids.Length == 0) return;
        var recipients = new Doc("userId", new Doc("$in", new BsonArray(ids)));
        var increment = new Doc("$inc", new Doc("activities.notifications", 1));
        if (tx == null) await db.Table("users").UpdateManyAsync(recipients, increment);
        else await db.Table("users").UpdateManyAsync(tx, recipients, increment);
    }
}
