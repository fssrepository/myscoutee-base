using System.Net.Http.Json;
using System.Text.Json;
using StackExchange.Redis;
using static MyScoutee.Jobs;
namespace MyScoutee;

public static class Delivery
{
    static int Option(string key, int fallback, int low = int.MinValue, int high = int.MaxValue,
        string prefix = "NOTIFICATIONS_OUTBOX_") =>
        int.TryParse(Env(prefix + key), System.Globalization.NumberStyles.AllowLeadingSign,
            System.Globalization.CultureInfo.InvariantCulture, out var n) && n >= low && n <= high ? n : fallback;
    static int Parameter(string key, int fallback, int low, int high) =>
        Option(key, Math.Clamp(fallback, low, high), low, high, "MYSCOUTEE_NOTIFICATIONS_");
    static readonly HuaweiClient Huawei = new(new HttpClient(new HttpClientHandler { AllowAutoRedirect = false })
        { Timeout = TimeSpan.FromSeconds(10), MaxResponseContentBufferSize = 1048576 });
    static async Task<Firebase> Messaging(IMongoDatabase db)
    {
        var cfg = await db.Table("deploymentConfigurations").Find(new Doc("_id", "deployment-configuration")).Project<Doc>(new Doc("firebase", 1)).FirstOrDefaultAsync();
        var f = cfg.Object("firebase");
        if (f.Flag("active")) return new Firebase(f.Text("projectId"), Credentials.Unseal("firebase-messaging-credential", f.Object("messagingCredentialEnvelope")));
        if (Env("FIREBASE_ENABLED", Production ? "true" : "false") != "true") throw Reject(503);
        var raw = await File.ReadAllTextAsync(Env("FIREBASE_SERVICE_ACCOUNT_PATH", Production ? "/run/secrets/firebase-service-account.json" : "../../secrets/firebase-service-account.json"));
        return new Firebase(Doc.Parse(raw).Text("project_id"), raw);
    }
    internal static (string Id, string Secret)? HuaweiCredentials()
    {
        var id = Env("HUAWEI_PUSH_CLIENT_ID").Trim();
        var secret = Env("HUAWEI_PUSH_CLIENT_SECRET").Trim();
        return id.Length > 0 && id.All(char.IsAsciiDigit) && secret.Length > 0 ? (id, secret) : null;
    }

    sealed class HuaweiClient(HttpClient client)
    {
        sealed class Grant((string Id, string Secret) credentials, string access, DateTimeOffset renew)
        {
            public readonly (string Id, string Secret) Credentials = credentials;
            public readonly string Access = access;
            public readonly DateTimeOffset Renew = renew;
        }
        Grant? grant;

        static async Task<JsonElement> Response(HttpResponseMessage response)
        {
            if (response.StatusCode != System.Net.HttpStatusCode.OK) throw Reject(503);
            return await response.Content.ReadFromJsonAsync<JsonElement>();
        }

        async Task<Grant> Access()
        {
            var credentials = HuaweiCredentials() ?? throw Reject(503);
            var now = DateTimeOffset.UtcNow;
            var saved = grant;
            if (saved != null && saved.Credentials == credentials && now < saved.Renew) return saved;
            using var form = new FormUrlEncodedContent(new Dictionary<string, string>
            {
                ["grant_type"] = "client_credentials", ["client_id"] = credentials.Id, ["client_secret"] = credentials.Secret
            });
            using var response = await client.PostAsync("https://oauth-login.cloud.huawei.com/oauth2/v3/token", form);
            var auth = await Response(response);
            var token = auth.GetProperty("access_token").GetString();
            if (string.IsNullOrWhiteSpace(token) || token.Any(char.IsControl) ||
                !int.TryParse(auth.GetProperty("expires_in").ToString(), System.Globalization.NumberStyles.None,
                    System.Globalization.CultureInfo.InvariantCulture, out var expires) || expires <= 0) throw Reject(503);
            return grant = new(credentials, token, now.AddSeconds(Math.Max(0, expires - 60)));
        }

        public async Task<bool> Send(string token, string title, string body)
        {
            var current = await Access();
            using var request = new HttpRequestMessage(HttpMethod.Post,
                "https://push-api.cloud.huawei.com/v1/" + current.Credentials.Id + "/messages:send");
            request.Headers.Authorization = new("Bearer", current.Access);
            var notification = new { title, body, click_action = new { type = 3 }, foreground_show = false };
            request.Content = JsonContent.Create(new { validate_only = false, message = new { token = new[] { token }, android = new { notification } } });
            using var response = await client.SendAsync(request);
            if (response.StatusCode == System.Net.HttpStatusCode.Unauthorized)
                Interlocked.CompareExchange(ref grant, null, current);
            var result = await Response(response);
            switch (result.GetProperty("code").GetString())
            {
                case "80000000": return true;
                case "80300007": return false;
                case "80200001":
                    Interlocked.CompareExchange(ref grant, null, current);
                    break;
                case "80100000":
                    using (var report = JsonDocument.Parse(result.GetProperty("msg").GetString()!))
                    {
                        var root = report.RootElement;
                        var invalid = root.GetProperty("illegal_tokens");
                        if (root.GetProperty("failure").GetInt32() == 1 && root.GetProperty("success").GetInt32() == 0 &&
                            invalid.GetArrayLength() > 0 && invalid.EnumerateArray().All(value => value.GetString() == token))
                            return false;
                    }
                    break;
            }
            throw Reject(503);
        }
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

    static async Task<(int, int)> Dispatch(IMongoDatabase db, Doc item, Doc claim, IConnectionMultiplexer? redis, HuaweiClient hms, Firebase? fcm = null)
    {
        var content = new PushContent(item);
        var data = content.Data;
        if (item.Text("deliveryStrategy") == "topic" && item.Text("topicName") != "")
        {
            await (fcm ?? await Messaging(db)).Send(content.Topic(item.Text("topicName")), CancellationToken.None); return (1, 0);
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
        var sender = data.GetValueOrDefault("senderUserId") ?? data.GetValueOrDefault("actorUserId") ?? item.Text("createdUser");
        var failed = new Dictionary<string, Exception>();
        var profiles = await ChatAlerts.DeliveryUsers(db, ids, sender);
        foreach (var u in profiles.Values)
        {
            foreach (var (device, addr) in ChatAlerts.Devices(u))
            {
                var key = ChatAlerts.Digest(addr);
                var huawei = addr.StartsWith("hms:"); var ios = addr.StartsWith("ios:");
                if (done.Contains(key) || (snapshot != null ? snapshot.Object(u.Text("userId")).Text(device) != key : huawei || ios)) continue;
                var token = huawei || ios ? addr[4..] : addr;
                var accepted = true;
                var invalid = false;
                var provider = huawei ? "hms" : ios ? "ios" : "firebase";
                if (failed.ContainsKey(provider)) continue;
                try
                {
                    if (huawei)
                    {
                        accepted = await hms.Send(token, content.Title, content.Body);
                        invalid = !accepted;
                    }
                    else
                    {
                        fcm ??= await Messaging(db);
                        try { await fcm.Send(content.Device(token, ios), CancellationToken.None); }
                        catch (FirebaseDeliveryFailure error)
                        {
                            accepted = false;
                            invalid = error.InvalidDevice;
                        }
                    }
                }
                catch (Exception error)
                {
                    failed[provider] = error;
                    continue;
                }
                if (accepted) success++;
                else failure++;
                done.Add(key);
                var change = await db.Table("notificationOutbox").UpdateOneAsync(claim, new Doc { { "$addToSet", new Doc("completedPushHashes", key) }, { "$set", new Doc { { "tokenSuccessCount", success }, { "tokenFailureCount", failure } } } });
                if (change.MatchedCount == 0) throw Reject(503);
                if (invalid) await Devices.RemoveRejectedDevice(db, u.Text("userId"), device, addr);
            }
        }
        if (failed.Count > 0) System.Runtime.ExceptionServices.ExceptionDispatchInfo.Throw(failed.Values.First());
        return (success, failure);
    }
    public static Task<int> Run(IMongoDatabase db, bool demo, DateTime at) => Run(db, demo, at, null);

    public static async Task<int> Run(IMongoDatabase db, bool demo, DateTime at, IConnectionMultiplexer? redis)
    {
        var rows = db.Table("notificationOutbox"); var ts = Stamp(at);
        await rows.UpdateManyAsync(new Doc { { "baseGroupId", BsonNull.Value }, { "status", "running" }, { "lockedUntil", new Doc("$lte", ts) } }, new Doc { { "$set", new Doc("status", "pending") }, { "$unset", new Doc("lockedUntil", "") } });
        var due = new Doc { { "baseGroupId", BsonNull.Value }, { "status", "pending" }, { "$and", new BsonArray(new[] { "nextRetryAt", "lockedUntil" }.Select(k => new Doc("$or", new BsonArray { new Doc(k, BsonNull.Value), new Doc(k, new Doc("$lte", ts)) }))) } };
        var hour = at.ToLocalTime().Hour;
        var start = Parameter("FIREBASE_WINDOW_START_HOUR", Option("DELIVERY_WINDOW_START_HOUR", 0, 0, 24), 0, 23);
        var end = Parameter("FIREBASE_WINDOW_END_HOUR", Option("DELIVERY_WINDOW_END_HOUR", 24, 0, 24), 0, 24);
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
                var (ok, bad) = demo || item.GetValue("firebaseDeliveryRequested", true) == BsonBoolean.False ? (0, 0) : await Dispatch(db, item, claim, redis, Huawei);
                fields["status"] = "sent"; fields["sentDate"] = Iso(); fields["tokenSuccessCount"] = ok; fields["tokenFailureCount"] = bad;
                unset["lastError"] = unset["completedPushHashes"] = "";
            }
            catch
            {
                var n = item.CountOf("retryCount") + 1;
                fields["status"] = "failed"; fields["retryCount"] = n; fields["nextRetryAt"] = BsonNull.Value; fields["lastError"] = "Push delivery failed.";
                if (n < Parameter("MAX_RETRIES", Math.Max(1, Option("MAX_RETRIES", 5)), 0, 20))
                {
                    int seconds = Parameter("INITIAL_BACKOFF_SECONDS", Option("RETRY_BASE_MS", 60000) / 1000, 1, 86400);
                    fields["status"] = "pending";
                    fields["nextRetryAt"] = Stamp(DateTime.UtcNow.AddSeconds(seconds << Math.Min(n - 1, 8)));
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
