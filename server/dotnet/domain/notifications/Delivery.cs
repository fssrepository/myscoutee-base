using System.Net.Http.Json;
using System.Text.Json;
using StackExchange.Redis;
using static MyScoutee.Jobs;
namespace MyScoutee;

public static class Delivery
{
    static int Option(string key, int value) => int.TryParse(Env("NOTIFICATIONS_OUTBOX_" + key), out var n) ? n : value;
    static readonly HttpClient Client = new(new HttpClientHandler { AllowAutoRedirect = false }) { Timeout = TimeSpan.FromSeconds(10) };
    static async Task<Firebase> Messaging(IMongoDatabase db)
    {
        var cfg = await db.Table("deploymentConfigurations").Find(new Doc("_id", "deployment-configuration")).Project<Doc>(new Doc("firebase", 1)).FirstAsync();
        var f = cfg.Object("firebase");
        if (f.Flag("active")) return new Firebase(f.Text("projectId"), Credentials.Unseal("firebase-messaging-credential", f.Object("messagingCredentialEnvelope")));
        if (Env("FIREBASE_ENABLED", Production ? "true" : "false") != "true") throw Reject(503);
        var raw = await File.ReadAllTextAsync(Env("FIREBASE_SERVICE_ACCOUNT_PATH", Production ? "/run/secrets/firebase-service-account.json" : "../../secrets/firebase-service-account.json"));
        return new Firebase(Doc.Parse(raw).Text("project_id"), raw);
    }
    static async Task<bool> Huawei(string token, PushContent content)
    {
        var id = Env("HUAWEI_PUSH_CLIENT_ID"); if (id.Length == 0 || !id.All(char.IsAsciiDigit)) throw Reject(503);
        using var auth = await Client.PostAsync("https://oauth-login.cloud.huawei.com/oauth2/v3/token", new FormUrlEncodedContent(new Dictionary<string, string> { { "grant_type", "client_credentials" }, { "client_id", id }, { "client_secret", Env("HUAWEI_PUSH_CLIENT_SECRET") } }));
        auth.EnsureSuccessStatusCode();
        var access = (await auth.Content.ReadFromJsonAsync<JsonElement>()).GetProperty("access_token").GetString();
        using var request = new HttpRequestMessage(HttpMethod.Post, "https://push-api.cloud.huawei.com/v1/" + id + "/messages:send");
        request.Headers.Authorization = new("Bearer", access);
        request.Content = JsonContent.Create(new { validate_only = false, message = new { token = new[] { token }, android = new { notification = new { title = content.Title, body = content.Body, click_action = new { type = 3 }, foreground_show = false } } } });
        using var response = await Client.SendAsync(request);
        response.EnsureSuccessStatusCode();
        return (await response.Content.ReadFromJsonAsync<JsonElement>()).GetProperty("code").GetString() switch { "80000000" => true, "80300007" => false, _ => throw Reject(503) };
    }
    sealed class PushContent
    {
        public readonly Dictionary<string, string> Data;
        public readonly string Title, Body;
        readonly object webpush;

        public PushContent(Doc item)
        {
            var saved = item.Object("payload");
            Data = saved.Where(e => e.Value.IsString).ToDictionary(e => e.Name, e => e.Value.AsString);
            static string First(params string[] values) => values.FirstOrDefault(value => value != "", "");
            var kind = item.Text("notificationType");
            var logo = First(saved.Text("productLogoUrl"), saved.Text("product_logo_url"));
            string Image(string key)
            {
                var value = First(item.Text(key + "Url"), saved.Text(key));
                var path = value.StartsWith('/') ? value[1..] : value;
                return path.ToLowerInvariant() is "" or "assets/logo/heart.png" or "assets/logo/heart.webp" ? logo : value;
            }
            Title = First(item.Text("title"), saved.Text("title"), saved.Text("productName"), saved.Text("product_name"));
            Body = First(item.Text("body"), saved.Text("body"), "You have a new notification.");
            var url = First(item.Text("clickUrl"), saved.Text("url"), "/game");
            var tag = First(item.Text("tag"), saved.Text("tag"), kind);
            var icon = Image("icon");
            var badge = Image("badge");
            Data.Remove("icon");
            Data.Remove("badge");
            void Put(string key, string value) { if (value != "") Data[key] = value; }
            Put("type", kind);
            Put("title", Title);
            Put("body", item.Text("body"));
            Put("url", url);
            Put("tag", tag);
            Put("icon", icon);
            Put("badge", badge);
            var urgent = kind.Contains("chat") || kind.Contains("invite") || kind.Contains("asset-review");
            webpush = new
            {
                data = Data,
                headers = new Dictionary<string, string> { ["Urgency"] = urgent ? "high" : "normal" },
                fcm_options = new { link = url },
                notification = new { title = Title, body = Body, icon, badge, tag, timestamp = DateTimeOffset.UtcNow.ToUnixTimeMilliseconds() }
            };
        }

        public object Topic(string topic) => new { topic = topic.StartsWith("/topics/", StringComparison.Ordinal) ? topic[8..] : topic, data = Data, webpush };
        public object Device(string token, bool ios)
        {
            if (!ios) return new { token, data = Data, webpush };
            return new
            {
                token, data = Data,
                apns = new
                {
                    headers = new Dictionary<string, string> { ["apns-push-type"] = "alert", ["apns-priority"] = "10" },
                    payload = new { aps = new { alert = new { title = Title, body = Body }, sound = "default" } }
                }
            };
        }
    }

    static async Task<(int, int)> Dispatch(IMongoDatabase db, Doc item, Doc claim, IConnectionMultiplexer? redis)
    {
        var content = new PushContent(item);
        var data = content.Data;
        if (item.Text("deliveryStrategy") == "topic" && item.Text("topicName") != "")
        {
            await (await Messaging(db)).Send(content.Topic(item.Text("topicName")), CancellationToken.None); return (1, 0);
        }
        var snapshot = item.GetValue("firebaseDevices", BsonNull.Value) as Doc;
        if (!item.GetValue("firebaseDeliveryRequested", BsonNull.Value).IsBsonNull) snapshot ??= new Doc();
        string[] ids;
        if (snapshot != null)
            ids = snapshot.Where(entry => entry.Value is Doc devices && devices.ElementCount > 0).Select(entry => entry.Name).ToArray();
        else
        {
            ids = item.List("recipientUserIds").OfType<BsonString>().Select(v => v.Value.Trim()).Where(v => v != "").Distinct().ToArray();
            if (ids.Length > 0 && item.Text("notificationType") == "chat-message")
            {
                var room = item.Text("entityId");
                if (room == "") room = item.Object("payload").Text("chatId");
                if (room != "" && redis != null)
                    ids = await ChatAlerts.RoomPresence(redis.GetDatabase(), false, room, "offline", ids);
            }
        }
        var done = item.List("completedPushHashes").Select(v => v.AsString).ToHashSet();
        var success = item.CountOf("tokenSuccessCount"); var failure = item.CountOf("tokenFailureCount");
        if (ids.Length == 0) return (success, failure);
        if (success + failure > 0 && done.Count == 0) throw Reject(503);
        Firebase? fcm = null;
        var sender = data.GetValueOrDefault("senderUserId") ?? data.GetValueOrDefault("actorUserId") ?? item.Text("createdUser");
        var profiles = await ChatAlerts.DeliveryUsers(db, ids, sender);
        foreach (var u in profiles.Values)
        {
            foreach (var (device, addr) in ChatAlerts.Devices(u))
            {
                var key = ChatAlerts.Digest(addr);
                var huawei = addr.StartsWith("hms:"); var ios = addr.StartsWith("ios:");
                if (done.Contains(key) || (snapshot != null ? snapshot.Object(u.Text("userId")).Text(device) != key : huawei || ios)) continue;
                var token = huawei || ios ? addr[4..] : addr;
                var valid = true;
                if (huawei) valid = await Huawei(token, content);
                else
                {
                    fcm ??= await Messaging(db);
                    var payload = content.Device(token, ios);
                    try { await fcm.Send(payload, CancellationToken.None); } catch (UnregisteredDevice) { valid = false; }
                }
                if (valid) success++;
                else
                {
                    failure++;
                    await Devices.RemoveRejectedDevice(db, u.Text("userId"), device, addr);
                }
                done.Add(key);
                var change = await db.Table("notificationOutbox").UpdateOneAsync(claim, new Doc { { "$addToSet", new Doc("completedPushHashes", key) }, { "$set", new Doc { { "tokenSuccessCount", success }, { "tokenFailureCount", failure } } } });
                if (change.MatchedCount == 0) throw Reject(503);
            }
        }
        return (success, failure);
    }
    public static Task<int> Run(IMongoDatabase db, bool demo, DateTime at) => Run(db, demo, at, null);

    public static async Task<int> Run(IMongoDatabase db, bool demo, DateTime at, IConnectionMultiplexer? redis)
    {
        var rows = db.Table("notificationOutbox"); var ts = Stamp(at);
        await rows.UpdateManyAsync(new Doc { { "baseGroupId", BsonNull.Value }, { "status", "running" }, { "lockedUntil", new Doc("$lte", ts) } }, new Doc { { "$set", new Doc("status", "pending") }, { "$unset", new Doc("lockedUntil", "") } });
        var due = new Doc { { "baseGroupId", BsonNull.Value }, { "status", "pending" }, { "$and", new BsonArray(new[] { "nextRetryAt", "lockedUntil" }.Select(k => new Doc("$or", new BsonArray { new Doc(k, BsonNull.Value), new Doc(k, new Doc("$lte", ts)) }))) } };
        var hour = at.ToLocalTime().Hour; var start = Option("DELIVERY_WINDOW_START_HOUR", 0); var end = Option("DELIVERY_WINDOW_END_HOUR", 24);
        if (!(start < end ? hour >= start && hour < end : hour >= start || hour < end)) due["firebaseDeliveryRequested"] = false;
        var count = 0;
        foreach (var row in await rows.Find(due).Sort(new Doc("createdDate", 1)).Project<Doc>(new Doc("_id", 1)).Limit(Math.Clamp(Option("BATCH_SIZE", 50), 1, 500)).ToListAsync())
        {
            if (!row.TryGetValue("_id", out var id) || id.IsBsonNull || id == "") continue;
            var lease = new Doc { { "status", "running" }, { "startedDate", ts }, { "updatedDate", ts }, { "lockedUntil", Stamp(DateTime.UtcNow.AddMilliseconds(Math.Max(1000, Option("LEASE_MS", 300000)))) } };
            due["_id"] = id;
            var item = await rows.FindOneAndUpdateAsync(due, new Doc("$set", lease), new FindOneAndUpdateOptions<Doc> { ReturnDocument = ReturnDocument.After });
            if (item == null) continue;
            var claim = new Doc { { "_id", id }, { "status", "running" }, { "lockedUntil", lease["lockedUntil"] } };
            var fields = new Doc("pendingCounterTracked", false); var unset = new Doc("lockedUntil", "");
            try
            {
                var (ok, bad) = demo || item.GetValue("firebaseDeliveryRequested", true) == BsonBoolean.False ? (0, 0) : await Dispatch(db, item, claim, redis);
                fields["status"] = "sent"; fields["sentDate"] = Iso(); fields["tokenSuccessCount"] = ok; fields["tokenFailureCount"] = bad;
                unset["lastError"] = unset["completedPushHashes"] = "";
            }
            catch
            {
                var n = item.CountOf("retryCount") + 1;
                fields["status"] = "failed"; fields["retryCount"] = n; fields["nextRetryAt"] = BsonNull.Value; fields["lastError"] = "Push delivery failed.";
                if (n < Option("MAX_RETRIES", 5))
                {
                    fields["status"] = "pending";
                    fields["nextRetryAt"] = Stamp(DateTime.UtcNow.AddMilliseconds((long)Math.Max(1000, Option("RETRY_BASE_MS", 60000)) << Math.Min(n - 1, 8)));
                    fields["pendingCounterTracked"] = item.Flag("pendingCounterTracked");
                }
            }
            fields["updatedDate"] = Iso();
            await rows.UpdateOneAsync(claim, new Doc { { "$set", fields }, { "$unset", unset } });
            count++;
        }
        return count;
    }
}
