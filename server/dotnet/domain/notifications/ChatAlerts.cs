using System.Net;
using System.Text;
using System.Security.Cryptography;
using StackExchange.Redis;
using Microsoft.Extensions.DependencyInjection;
namespace MyScoutee;

public static class ChatAlerts
{
    static readonly Lazy<string> Lua = new(() => File.ReadAllText(Path.Combine(AppContext.BaseDirectory, "../../resources/chat/presence.lua")));
    static Task<RedisResult> Presence(HttpContext ctx, string id, string op, params string[] args)
    {
        RedisKey key = "activities:chat:presence:" + (ctx.IsDemo() ? "demo:" : "real:") + id;
        return ctx.Databases().Redis.GetDatabase().ScriptEvaluateAsync(Lua.Value, [key], [op, .. args.Select(v => (RedisValue)v)]);
    }
    public static async Task Track(HttpContext ctx, string id, string uid, CancellationToken cancel)
    {
        var socket = Guid.NewGuid().ToString();
        try
        {
            while (!cancel.IsCancellationRequested)
            {
                try { await Presence(ctx, id, "join", uid, socket); } catch (RedisException) { }
                await Task.Delay(TimeSpan.FromSeconds(30), cancel);
            }
        }
        catch (OperationCanceledException) when (cancel.IsCancellationRequested) { }
        finally { try { await Presence(ctx, id, "leave", uid, socket); } catch (RedisException) { } }
    }
    internal static string Digest(string value) => Convert.ToHexStringLower(SHA256.HashData(Encoding.UTF8.GetBytes(value)));
    internal static IEnumerable<(string Id, string Token)> Devices(Doc user)
    {
        var location = user.Object("locationCoordinates");
        if (!new[] { "latitude", "longitude" }.All(k => location.GetValue(k, BsonNull.Value) is { IsNumeric: true } v && double.IsFinite(v.ToDouble()))) yield break;
        foreach (var d in user.List("devices").OfType<Doc>())
        {
            if (!d.Flag("notificationsEnabled")) continue;
            var token = d.Text("firebaseToken");
            if (d.Text("huaweiToken") != "") token = "hms:" + d.Text("huaweiToken");
            else if (token != "" && d.Text("platform") == "ios-native") token = "ios:" + token;
            if (token != "") yield return (d.Text("deviceId"), token);
        }
    }
    public static async Task Notify(HttpContext ctx, string cid, List<Doc> copies, View v)
    {
        string Field(string k) => v.GetValueOrDefault(k)?.ToString() ?? "";
        var sender = Field("senderId");
        var members = copies.SelectMany(c => c.List("memberIds").Where(id => id.IsString).Select(id => id.AsString).Append(c.Text("ownerUserId"))).Where(id => id != "" && id != sender).Distinct().ToArray();
        if (members.Length == 0 || Field("senderGender") == "system") return;
        var offline = (RedisResult[]?)await Presence(ctx, cid, "offline", members) ?? [];
        if (offline.Length == 0) return;
        var ids = offline.Select(r => r.ToString()).ToArray();
        var db = ctx.Db();
        var cfg = await db.Table("deploymentConfigurations").Find(new Doc("_id", "deployment-configuration")).Project<Doc>(new Doc { { "branding", 1 }, { "firebase.active", 1 } }).FirstOrDefaultAsync();
        var brand = cfg.Object("branding");
        var firebase = !ctx.IsDemo() && (cfg.Object("firebase").Flag("active") || Env("FIREBASE_ENABLED") == "true");
        var huawei = !ctx.IsDemo() && Env("HUAWEI_PUSH_CLIENT_ID") is { Length: > 0 } client && client.All(char.IsAsciiDigit) && Env("HUAWEI_PUSH_CLIENT_SECRET") != "";
        var recipients = new Doc("userId", new Doc("$in", new BsonArray(ids)));
        var snapshot = new Doc(); foreach (var id in ids) snapshot[id] = new Doc();
        if (firebase || huawei)
        {
            foreach (var u in await db.Table("users").Find(recipients).Project<Doc>(new Doc { { "userId", 1 }, { "devices", 1 }, { "locationCoordinates", 1 } }).ToListAsync())
            {
                foreach (var (id, token) in Devices(u)) if (token.StartsWith("hms:") ? huawei : firebase) snapshot.Object(u.Text("userId"))[id] = Digest(token);
            }
        }
        var name = Field("senderName"); var mid = Field("id"); var ts = Field("sentAtIso"); var content = Field("text"); var title = copies[0].Text("title"); if (title == "") title = name;
        if (title == "" || content == "")
        {
            var labels = (await ctx.RequestServices.GetRequiredService<Catalog>().Load(db, "en")).Data!;
            if (title == "") title = labels["notification.source.chat"]; if (content == "") content = labels["chat.message"];
        }
        var body = (name == "" ? "" : name + ": ") + (content.Length > 140 ? Encoding.UTF8.GetString(Encoding.UTF8.GetBytes(content[..137])) + "..." : content);
        var url = "/game?chatId=" + WebUtility.UrlEncode(cid) + "&messageId=" + WebUtility.UrlEncode(mid);
        var logo = brand.Text("logoUrl"); var icon = Field("senderImageUrl") == "" ? logo : Field("senderImageUrl");
        var payload = new Doc { { "chatId", cid }, { "messageId", mid }, { "senderId", sender }, { "senderName", name }, { "chatTitle", title }, { "text", Field("text") }, { "timestampMillis", DateTimeOffset.Parse(ts).ToUnixTimeMilliseconds().ToString() }, { "notification_title_key", "notification.kind.chat-message.title" }, { "notification_message_key", "notification.kind.chat-message.message" }, { "productName", brand.Text("productName") }, { "productLogoUrl", logo }, { "productBrandingRevision", brand.CountOf("revision").ToString() }, { "type", "chat-message" }, { "title", title }, { "body", body }, { "url", url }, { "tag", "chat-" + cid }, { "icon", icon }, { "badge", logo } };
        var hash = Digest(string.Join("\n", payload.Names.Order(StringComparer.Ordinal).Select(k => k + "=" + payload.Text(k))));
        var common = new Doc { { "payload", payload }, { "title", title }, { "createdDate", ts }, { "updatedDate", ts }, { "createdUser", sender }, { "updatedUser", sender } };
        var oid = ObjectId.GenerateNewId(); var sync = Guid.NewGuid().ToString();
        await db.Table("notificationOutbox").InsertOneAsync(new Doc { { "_id", oid }, { "syncKey", sync }, { "notificationType", "chat-message" }, { "entityType", "chat" }, { "entityId", cid }, { "recipientScope", "chat-members" }, { "recipientUserIds", new BsonArray(ids) }, { "deliveryStrategy", ids.Length >= 3 ? "multicast" : "direct" }, { "firebaseDevices", snapshot }, { "firebaseDeliveryRequested", firebase || huawei }, { "body", body }, { "clickUrl", url }, { "iconUrl", icon }, { "badgeUrl", logo }, { "tag", "chat-" + cid }, { "payloadHash", hash }, { "collapseKey", "chat-message:chat:" + cid + ":chat-members:" + hash }, { "status", "pending" }, { "pendingCounterTracked", true }, { "retryCount", 0 }, { "nextRetryAt", ts }, { "tokenSuccessCount", 0 }, { "tokenFailureCount", 0 } }.Merge(common));
        await db.Table("userNotifications").BulkWriteAsync(ids.Select(uid => new UpdateOneModel<Doc>(new Doc("syncKey", sync + ":" + uid), new Doc("$setOnInsert", new Doc { { "outboxId", oid.ToString() }, { "recipientUserId", uid }, { "kind", "chat-message" }, { "category", "chat" }, { "message", body }, { "sourceType", "chat" }, { "sourceId", cid }, { "actionPath", url }, { "senderUserId", sender }, { "revision", 1 }, { "occurrenceCount", 1 } }.Merge(common))) { IsUpsert = true }), new BulkWriteOptions { IsOrdered = false });
        await db.Table("users").UpdateManyAsync(recipients, new Doc("$inc", new Doc("activities.notifications", 1)));
    }
}
