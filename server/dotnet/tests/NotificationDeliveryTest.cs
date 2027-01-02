using System;
using System.Collections.Generic;
using System.Linq;
using System.IO;
using Microsoft.AspNetCore.Http;
using System.Net;
using System.Net.Http;
using System.Net.Http.Json;
using System.Threading;
using System.Reflection;
using System.Text.Json;
using System.Threading.Tasks;
using Microsoft.Extensions.DependencyInjection;
using Microsoft.VisualStudio.TestTools.UnitTesting;
using MongoDB.Bson;
using MongoDB.Driver;
using Doc = MongoDB.Bson.BsonDocument;

namespace MyScoutee.Tests;

[TestClass, DoNotParallelize]
public sealed class NotificationDeliveryTest
{
    sealed class Provider : HttpMessageHandler
    {
        public readonly Queue<object> Replies = new();
        public readonly List<(string Body, string Authorization)> Requests = new();
        protected override async Task<HttpResponseMessage> SendAsync(HttpRequestMessage request, CancellationToken cancel)
        {
            Requests.Add((await request.Content!.ReadAsStringAsync(cancel), request.Headers.Authorization?.ToString()));
            var reply = Replies.Dequeue();
            if (reply is HttpResponseMessage response) return response;
            return reply is HttpStatusCode status ? new(status) : new(HttpStatusCode.OK) { Content = JsonContent.Create(reply) };
        }
    }

    [TestMethod]
    public async Task HuaweiVerifiesGrantsAndRequiresConsistentDeviceReports()
    {
        const string id = "HUAWEI_PUSH_CLIENT_ID", secret = "HUAWEI_PUSH_CLIENT_SECRET";
        var oldId = Environment.GetEnvironmentVariable(id);
        var oldSecret = Environment.GetEnvironmentVariable(secret);
        using var provider = new Provider();
        using var client = new HttpClient(provider);
        var type = typeof(Delivery).GetNestedType("HuaweiClient", BindingFlags.NonPublic)!;
        var worker = Activator.CreateInstance(type, client);
        Task<bool> Send() => (Task<bool>)type.GetMethod("Send")!.Invoke(worker, ["phone", "News", "Hello"])!;
        var replies = provider.Replies;
        var requests = provider.Requests;
        var ok = new { code = "80000000" };
        try
        {
            Environment.SetEnvironmentVariable(secret, " ");
            foreach (var app in new[] { " ", "-", " 123 " })
            {
                Environment.SetEnvironmentVariable(id, app);
                await Assert.ThrowsAsync<BadHttpRequestException>(Send);
            }
            Assert.IsEmpty(requests);
            Environment.SetEnvironmentVariable(secret, " private&secret ");
            foreach (var bad in new object[] { new { access_token = " " }, new { access_token = "x\n" },
                new { access_token = "x", expires_in = 0 }, new { access_token = "x", expires_in = 2147483648L },
                HttpStatusCode.Created })
            {
                replies.Enqueue(bad);
                await Assert.ThrowsAsync<BadHttpRequestException>(Send);
            }
            requests.Clear();
            replies.Enqueue(new { access_token = "short", expires_in = 60 });
            replies.Enqueue(ok);
            replies.Enqueue(new { access_token = "old", expires_in = "3600" });
            replies.Enqueue(ok);
            replies.Enqueue(new { code = "80300007" });
            Assert.IsTrue(await Send());
            Assert.IsTrue(await Send());
            Assert.IsFalse(await Send());
            Assert.HasCount(5, requests);
            Assert.AreEqual("grant_type=client_credentials&client_id=123&client_secret=private%26secret", requests[0].Body);
            Assert.AreEqual("Bearer old", requests[4].Authorization);
            using var sent = JsonDocument.Parse(requests[1].Body);
            var message = sent.RootElement.GetProperty("message");
            Assert.AreEqual("phone", message.GetProperty("token")[0].GetString());
            Assert.AreEqual("News", message.GetProperty("android").GetProperty("notification").GetProperty("title").GetString());
            foreach (var (failure, success, illegal_tokens) in new[] { (2, 0, new[] { "phone" }), (1, 1, new[] { "phone" }),
                (1, 0, Array.Empty<string>()), (1, 0, new[] { "other" }) })
            {
                replies.Enqueue(new { code = "80100000", msg = JsonSerializer.Serialize(new { failure, success, illegal_tokens }) });
                await Assert.ThrowsAsync<BadHttpRequestException>(Send);
            }
            replies.Enqueue(new { code = "80100000", msg = """{"failure":1,"success":0,"illegal_tokens":["phone"]}""" });
            Assert.IsFalse(await Send());
            foreach (var failure in new object[] { new { code = "80200001" }, HttpStatusCode.Unauthorized })
            {
                replies.Enqueue(failure);
                replies.Enqueue(new { access_token = "new", expires_in = 300 });
                replies.Enqueue(ok);
                await Assert.ThrowsAsync<BadHttpRequestException>(Send);
                Assert.IsTrue(await Send());
                Assert.AreEqual("Bearer new", requests[^1].Authorization);
            }
            replies.Enqueue(new { code = "unknown" });
            await Assert.ThrowsAsync<BadHttpRequestException>(Send);
            Assert.IsEmpty(replies);
        }
        finally
        {
            Environment.SetEnvironmentVariable(id, oldId);
            Environment.SetEnvironmentVariable(secret, oldSecret);
        }
    }

    [TestMethod]
    public void PushUsesSavedBrandWithoutChangingTheStoredRecord()
    {
        var type = typeof(Delivery).GetNestedType("PushContent", BindingFlags.NonPublic)!;
        JsonElement Render(Doc item, string target, params object[] args) =>
            JsonSerializer.SerializeToElement(type.GetMethod(target)!.Invoke(Activator.CreateInstance(type, item), args), JsonSerializerOptions.Web);
        var payload = new Doc { { "product_name", " Community " }, { "product_logo_url", "/brand.png" },
            { "icon", "/assets/logo/heart.webp" }, { "badge", "assets/logo/heart.png" }, { "custom", "kept" } };
        var item = new Doc { { "notificationType", "chat-message" }, { "payload", payload } };
        var saved = item.DeepClone();
        var message = Render(item, "Device", "device", false);
        var data = message.GetProperty("data");
        var web = message.GetProperty("webpush");
        Assert.AreEqual(saved, item);
        Assert.AreEqual("kept", data.GetProperty("custom").GetString());
        Assert.IsFalse(data.TryGetProperty("body", out _));
        Assert.AreEqual("/brand.png", data.GetProperty("icon").GetString());
        Assert.AreEqual("/brand.png", data.GetProperty("badge").GetString());
        Assert.AreEqual("high", web.GetProperty("headers").GetProperty("Urgency").GetString());
        Assert.AreEqual("/game", web.GetProperty("fcm_options").GetProperty("link").GetString());
        Assert.AreEqual("chat-message", web.GetProperty("notification").GetProperty("tag").GetString());
        Assert.IsTrue(web.GetProperty("notification").GetProperty("timestamp").GetInt64() > 0);
        var apple = Render(item, "Device", "device", true).GetProperty("apns");
        Assert.AreEqual("10", apple.GetProperty("headers").GetProperty("apns-priority").GetString());
        var alert = apple.GetProperty("payload").GetProperty("aps").GetProperty("alert");
        Assert.AreEqual("Community", alert.GetProperty("title").GetString());
        Assert.AreEqual("You have a new notification.", alert.GetProperty("body").GetString());
        var news = Render(new Doc { { "notificationType", "news" }, { "title", "News" }, { "body", "Message" },
            { "iconUrl", "/article.webp" }, { "clickUrl", "/news" }, { "tag", "release" } }, "Topic", "/topics/news");
        Assert.AreEqual("news", news.GetProperty("topic").GetString());
        Assert.AreEqual("normal", news.GetProperty("webpush").GetProperty("headers").GetProperty("Urgency").GetString());
        data = news.GetProperty("data");
        Assert.AreEqual("News", data.GetProperty("title").GetString());
        Assert.AreEqual("Message", data.GetProperty("body").GetString());
        Assert.AreEqual("/article.webp", data.GetProperty("icon").GetString());
        Assert.AreEqual("/news", data.GetProperty("url").GetString());
        Assert.AreEqual("release", data.GetProperty("tag").GetString());
        Assert.AreEqual("other", Render(new Doc(), "Topic", "other").GetProperty("topic").GetString());
    }

    static readonly DateTime At = new(2026, 1, 1, 12, 0, 0, DateTimeKind.Utc);

    [TestMethod]
    public async Task LocalWindowHonorsBoundsAndFirebaseOverrides()
    {
        const string start = "NOTIFICATIONS_OUTBOX_DELIVERY_WINDOW_START_HOUR", end = "NOTIFICATIONS_OUTBOX_DELIVERY_WINDOW_END_HOUR";
        const string from = "MYSCOUTEE_NOTIFICATIONS_FIREBASE_WINDOW_START_HOUR", to = "MYSCOUTEE_NOTIFICATIONS_FIREBASE_WINDOW_END_HOUR";
        const string batch = "NOTIFICATIONS_OUTBOX_BATCH_SIZE";
        var prior = new[] { start, end, from, to, batch }.ToDictionary(key => key, Environment.GetEnvironmentVariable);
        var queue = new Queue([]);
        async Task Check(int hour, bool inside)
        {
            await Delivery.Run(queue.Rows.Database(), false, new DateTime(2026, 1, 5, hour, 0, 0, DateTimeKind.Local));
            Assert.AreEqual(inside, !queue.Rows.Filter.Contains("firebaseDeliveryRequested"));
            if (!inside) Assert.IsFalse(queue.Rows.Filter["firebaseDeliveryRequested"].AsBoolean);
            Assert.AreEqual(50, queue.Rows.Options.Limit);
        }
        try
        {
            Environment.SetEnvironmentVariable(batch, "1.5");
            Environment.SetEnvironmentVariable(from, "-2");
            Environment.SetEnvironmentVariable(to, "25");
            foreach (var (a, b, hour, inside) in new[] {
                (8, 18, 7, false),
                (8, 18, 8, true),
                (8, 18, 18, false),
                (22, 6, 23, true),
                (22, 6, 5, true),
                (22, 6, 6, false),
                (22, 6, 12, false),
                (8, 8, 3, true),
                (0, 24, 23, true),
                (-1, 25, 12, true),
                (24, 24, 8, false),
                (24, 24, 23, true),
            })
            {
                Environment.SetEnvironmentVariable(start, a.ToString());
                Environment.SetEnvironmentVariable(end, b.ToString());
                await Check(hour, inside);
            }
            Environment.SetEnvironmentVariable(from, "8");
            Environment.SetEnvironmentVariable(to, "15");
            await Check(8, true);
            await Check(15, false);
        }
        finally { foreach (var (key, value) in prior) Environment.SetEnvironmentVariable(key, value); }
    }

    sealed class Queue
    {
        public readonly MongoRead.Script Rows = new("notificationOutbox");
        public readonly Dictionary<string, Doc> Updates = [];
        public readonly List<string> Reads = [], Claims = [];
        public string Fail = "";

        public Queue(Dictionary<string, Doc> items)
        {
            Rows.Rows = [new Doc(), new Doc("_id", BsonNull.Value), new Doc("_id", ""), .. items.Keys.Select(id => new Doc("_id", id))];
            Rows.Related = new MongoRead.Script("users") {
                SelectRows = query => {
                    Reads.Add(query["userId"]["$in"].AsBsonArray.Single().AsString);
                    return [];
                }
            };
            Rows.FindAndUpdate = (query, change, options) => {
                if (Fail == "claim") throw new MongoException(Fail);
                Assert.AreEqual("pending", query["status"].AsString);
                Assert.AreEqual(ReturnDocument.After, options.ReturnDocument);
                Assert.AreEqual(2, query["$and"].AsBsonArray.Count);
                var id = query["_id"].AsString;
                Claims.Add(id);
                return items[id];
            };
            Rows.Update = (query, change) => {
                Assert.AreEqual("running", query["status"].AsString);
                if (query.Contains("_id"))
                {
                    if (Fail == "finish") throw new MongoException(Fail);
                    Assert.IsTrue(query["lockedUntil"].IsString);
                    Updates[query["_id"].AsString] = change;
                }
                else
                {
                    Assert.AreEqual("pending", change["$set"]["status"].AsString);
                    Assert.IsTrue(query["lockedUntil"]["$lte"].IsString);
                }
                return new UpdateResult.Acknowledged(1, 1, null);
            };
        }
    }

    [TestMethod]
    public async Task MissingDeploymentUsesOnlyEnabledFileAndActiveDeploymentOverridesIt()
    {
        const string key = "OPERATOR_CONFIGURATION_MASTER_KEY_PATH", file = "FIREBASE_SERVICE_ACCOUNT_PATH";
        const string enabled = "FIREBASE_ENABLED", profile = "SPRING_PROFILES_ACTIVE";
        var prior = new[] { key, file, enabled, profile }.ToDictionary(k => k, Environment.GetEnvironmentVariable);
        var path = Path.GetTempFileName();
        var account = Path.GetTempFileName();
        var config = new MongoRead.Script("deploymentConfigurations") { Rows = [] };
        Task Messaging() => (Task)typeof(Delivery).GetMethod("Messaging", BindingFlags.Static | BindingFlags.NonPublic)!
            .Invoke(null, [config.Database()])!;
        try
        {
            const string raw = """{"project_id":"mock","type":"service_account","client_email":"mock@example.org"}""";
            await File.WriteAllTextAsync(path, new string('a', 64));
            await File.WriteAllTextAsync(account, raw);
            Environment.SetEnvironmentVariable(key, path);
            Environment.SetEnvironmentVariable(file, account);
            Environment.SetEnvironmentVariable(enabled, null);
            Environment.SetEnvironmentVariable(profile, "prod");
            await Messaging();
            Assert.AreEqual("deployment-configuration", config.Filter["_id"].AsString);
            Environment.SetEnvironmentVariable(profile, "test");
            var error = await Assert.ThrowsAsync<BadHttpRequestException>(Messaging);
            Assert.AreEqual(503, error.StatusCode);
            Environment.SetEnvironmentVariable(enabled, "true");
            await Messaging();
            Environment.SetEnvironmentVariable(enabled, "false");
            File.Delete(account);
            config.Rows = [new Doc("firebase", new Doc("active", true).Add("projectId", "mock")
                .Add("messagingCredentialEnvelope", Credentials.Seal("firebase-messaging-credential", raw)))];
            await Messaging();
            config.Rows[0]["firebase"]["active"] = "false";
            Assert.AreEqual(503, (await Assert.ThrowsAsync<BadHttpRequestException>(Messaging)).StatusCode);
        }
        finally
        {
            foreach (var (name, value) in prior) Environment.SetEnvironmentVariable(name, value);
            File.Delete(path);
            File.Delete(account);
        }
    }

    [TestMethod]
    public async Task FirebaseRetrySkipsConfirmedHashesAndDeletesOnlyVerifiedDeviceFailures()
    {
        using var provider = new Provider();
        using var transport = new HttpClient(provider);
        var type = typeof(Delivery).Assembly.GetType("MyScoutee.Firebase")!;
        var fcm = Activator.CreateInstance(type, "mock", """{"type":"service_account","client_email":"mock@example.org"}""", transport);
        const BindingFlags fields = BindingFlags.Instance | BindingFlags.NonPublic;
        type.GetField("token", fields)!.SetValue(fcm, "mock");
        type.GetField("expires", fields)!.SetValue(fcm, DateTime.UtcNow.AddMinutes(10));
        var devices = new BsonArray(new[] { "ok", "gone", "invalid", "other", "ok", "retry" }.Select((token, i) =>
            new Doc("deviceId", i.ToString()).Add("firebaseToken", token).Add("notificationsEnabled", true)
                .Add("platform", i == 1 ? "ios-native" : "web")));
        var user = new Doc("userId", "owner").Add("devices", devices)
            .Add("locationCoordinates", new Doc("latitude", 1.0).Add("longitude", 2.0));
        var snapshot = (Doc)typeof(ChatAlerts).GetMethod("DeliveryDevices", BindingFlags.Static | BindingFlags.NonPublic)!
            .Invoke(null, [user, true, false])!;
        var item = new Doc("firebaseDeliveryRequested", true).Add("firebaseDevices", new Doc("owner", snapshot));
        var queue = new Queue([]);
        var rows = queue.Rows;
        var updates = new List<Doc>();
        var removed = new List<Doc>();
        bool held = true;
        rows.Related.SelectRows = _ => [user];
        rows.Related.Update = (filter, update) =>
        {
            Assert.AreEqual("owner", filter["userId"].AsString);
            removed.Add(update["$pull"]["devices"].AsBsonDocument);
            return new UpdateResult.Acknowledged(1, 1, null);
        };
        rows.Update = (filter, update) =>
        {
            Assert.AreEqual("lease", filter["lockedUntil"].AsString);
            updates.Add(update);
            return new UpdateResult.Acknowledged(held ? 1 : 0, held ? 1 : 0, null);
        };
        var hms = Activator.CreateInstance(typeof(Delivery).GetNestedType("HuaweiClient", BindingFlags.NonPublic)!, transport);
        Task<(int, int)> Dispatch(Doc row, bool configured = true) => (Task<(int, int)>)typeof(Delivery)
            .GetMethod("Dispatch", BindingFlags.Static | BindingFlags.NonPublic)!
            .Invoke(null, [rows.Database(), row, new Doc("lockedUntil", "lease"), null, hms, configured ? fcm : null])!;
        static HttpResponseMessage Failure(string errorCode) => new(HttpStatusCode.BadRequest)
        {
            Content = JsonContent.Create(new { error = new { details = new[] { new { errorCode } } } })
        };
        var ok = new { name = "projects/mock/messages/m" };
        provider.Replies.Enqueue(ok);
        foreach (var code in new[] { "UNREGISTERED", "INVALID_ARGUMENT", "OTHER" }) provider.Replies.Enqueue(Failure(code));
        provider.Replies.Enqueue(new HttpResponseMessage(HttpStatusCode.ServiceUnavailable) { Content = JsonContent.Create(new { }) });
        await Assert.ThrowsAsync<HttpRequestException>(() => Dispatch(item));
        var sent = provider.Requests.Select(r => Doc.Parse(r.Body)["message"].AsBsonDocument).ToArray();
        CollectionAssert.AreEqual(new[] { "ok", "gone", "invalid", "other", "retry" }, sent.Select(m => m["token"].AsString).ToArray());
        Assert.IsTrue(sent[1].Contains("apns") && !sent[1].Contains("webpush"));
        CollectionAssert.AreEqual(new[] { "gone", "invalid" }, removed.Select(d => d["firebaseToken"].AsString).ToArray());
        Assert.AreEqual("ios-native", removed[0]["platform"].AsString);
        var hashes = new BsonArray(updates.Select(r => r["$addToSet"]["completedPushHashes"]));
        Assert.AreEqual(new BsonArray(snapshot.Values.Take(4)), hashes);
        item.AddRange(updates[3]["$set"].AsBsonDocument).Add("completedPushHashes", hashes);
        devices[5]["firebaseToken"] = "changed";
        Assert.AreEqual((1, 3), await Dispatch(item));
        Assert.HasCount(5, provider.Requests);
        held = false;
        provider.Replies.Enqueue(Failure("UNREGISTERED"));
        var stale = new Doc("firebaseDeliveryRequested", true).Add("firebaseDevices", new Doc("owner", new Doc("1", snapshot["1"])));
        await Assert.ThrowsAsync<BadHttpRequestException>(() => Dispatch(stale));
        Assert.HasCount(2, removed);
        held = true;
        user["devices"] = new BsonArray {
            new Doc("deviceId", "web").Add("firebaseToken", "retry").Add("notificationsEnabled", true),
            new Doc("deviceId", "next").Add("firebaseToken", "later").Add("notificationsEnabled", true),
            new Doc("deviceId", "hms").Add("huaweiToken", "offline").Add("platform", "huawei-native").Add("notificationsEnabled", true),
            new Doc("deviceId", "phone").Add("firebaseToken", "apple").Add("platform", "ios-native").Add("notificationsEnabled", true)
        };
        var plan = (Doc)typeof(ChatAlerts).GetMethod("DeliveryDevices", BindingFlags.Static | BindingFlags.NonPublic)!
            .Invoke(null, [user, true, true])!;
        var mixed = new Doc("firebaseDeliveryRequested", true).Add("firebaseDevices", new Doc("owner", plan));
        provider.Requests.Clear();
        var previousId = Environment.GetEnvironmentVariable("HUAWEI_PUSH_CLIENT_ID");
        var previousSecret = Environment.GetEnvironmentVariable("HUAWEI_PUSH_CLIENT_SECRET");
        try
        {
            Environment.SetEnvironmentVariable("HUAWEI_PUSH_CLIENT_ID", "-");
            foreach (var response in new object[] { HttpStatusCode.ServiceUnavailable, ok, HttpStatusCode.ServiceUnavailable })
                provider.Replies.Enqueue(response is HttpStatusCode status ?
                    new HttpResponseMessage(status) { Content = JsonContent.Create(new { }) } : response);
            await Assert.ThrowsAsync<HttpRequestException>(() => Dispatch(mixed));
            Assert.AreEqual(plan["phone"], updates[^1]["$addToSet"]["completedPushHashes"]);
            mixed.Add("tokenSuccessCount", 1).Add("completedPushHashes", new BsonArray { plan["phone"] });
            await Assert.ThrowsAsync<HttpRequestException>(() => Dispatch(mixed));
            CollectionAssert.AreEqual(new[] { "retry", "apple", "retry" }, provider.Requests
                .Select(r => Doc.Parse(r.Body)["message"]["token"].AsString).ToArray());

            Environment.SetEnvironmentVariable("HUAWEI_PUSH_CLIENT_ID", "456");
            Environment.SetEnvironmentVariable("HUAWEI_PUSH_CLIENT_SECRET", "mock");
            provider.Replies.Enqueue(new { access_token = "hms", expires_in = 300 });
            provider.Replies.Enqueue(new { code = "80300007" });
            var onlyHuawei = new Doc("firebaseDeliveryRequested", true)
                .Add("firebaseDevices", new Doc("owner", new Doc("hms", plan["hms"])));
            Assert.AreEqual((0, 1), await Dispatch(onlyHuawei));
            Assert.AreEqual("offline", removed[^1]["huaweiToken"].AsString);
        }
        finally
        {
            Environment.SetEnvironmentVariable("HUAWEI_PUSH_CLIENT_SECRET", previousSecret);
            Environment.SetEnvironmentVariable("HUAWEI_PUSH_CLIENT_ID", previousId);
        }

        user["devices"][0]["firebaseToken"] = user["devices"][1]["firebaseToken"];
        provider.Requests.Clear();
        provider.Replies.Enqueue(ok);
        var legacy = new Doc("recipientUserIds", new BsonArray { "owner" });
        Assert.AreEqual((1, 0), await Dispatch(legacy));
        Assert.AreEqual("later", Doc.Parse(provider.Requests.Single().Body)["message"]["token"].AsString);
        rows.Related.Related = new MongoRead.Script("deploymentConfigurations") { Failure = "find" };
        await Assert.ThrowsAsync<MongoException>(() => Dispatch(legacy, false));
        var topic = new Doc("deliveryStrategy", "topic").Add("topicName", "news");
        await Assert.ThrowsAsync<MongoException>(() => Dispatch(topic, false));

        provider.Replies.Enqueue(ok);
        Assert.AreEqual((1, 0), await Dispatch(new Doc("deliveryStrategy", "topic").Add("topicName", " /topics/news ")));
        Assert.AreEqual("news", Doc.Parse(provider.Requests[^1].Body)["message"]["topic"].AsString);
    }

    [TestMethod]
    public async Task OnlySavedDeviceChoicesAndLegacyOwnersReachTheLookup()
    {
        Doc Saved() => new Doc("firebaseDeliveryRequested", true).Add("recipientUserIds", new BsonArray { "later" });
        var items = new Dictionary<string, Doc> {
            ["lost"] = null, ["missing"] = Saved(), ["empty"] = Saved().Add("firebaseDevices", new Doc("later", new Doc()).Add("absent", BsonNull.Value)),
            ["disabled"] = new Doc("firebaseDeliveryRequested", false), ["noRecipients"] = new Doc(),
            ["selected"] = Saved().Add("firebaseDevices", new Doc("empty", new Doc()).Add("owner", new Doc("phone", "saved"))),
            ["old"] = new Doc("recipientUserIds", new BsonArray { "legacy" }).Add("deliveryStrategy", "topic").Add("topicName", " ")
        };
        var queue = new Queue(items);
        Assert.AreEqual(6, await Delivery.Run(queue.Rows.Database(), false, At));
        CollectionAssert.AreEqual(items.Keys.ToArray(), queue.Claims);
        CollectionAssert.AreEqual(new[] { "owner", "legacy" }, queue.Reads);
        Assert.AreEqual(6, queue.Updates.Count);
        foreach (var update in queue.Updates.Values)
        {
            Assert.AreEqual("sent", update["$set"]["status"].AsString);
            Assert.IsFalse(update["$set"]["pendingCounterTracked"].AsBoolean);
            Assert.IsTrue(update["$unset"].AsBsonDocument.Contains("completedPushHashes"));
        }
    }

    [TestMethod]
    public async Task OnlyLegacyChatRechecksCurrentPresence()
    {
        using var services = ChatStreamTest.RecordingRedis([]);
        var redis = services.GetRequiredService<Bootstrap.Store>().Redis;
        Doc Chat(params string[] ids) => new Doc("notificationType", "chat-message")
            .Add("recipientUserIds", new BsonArray(ids));
        var queue = new Queue(new() {
            ["fallback"] = Chat("p", " offline ", "offline", "").Add("payload", new Doc("chatId", "room")),
            ["explicit"] = Chat("p").Add("entityId", "other"),
            ["missing"] = Chat("p"),
            ["saved"] = Chat("p").Add("entityId", "room").Add("firebaseDeliveryRequested", true)
                .Add("firebaseDevices", new Doc("p", new Doc("d", "saved")))
        });
        Assert.AreEqual(4, await Delivery.Run(queue.Rows.Database(), false, At, redis));
        CollectionAssert.AreEqual(new[] { "offline", "p", "p" }, queue.Reads);
        Assert.IsTrue(queue.Updates.Values.All(row => row["$set"]["status"].AsString == "sent"));
    }

    [TestMethod]
    public async Task MissingCheckpointsRetryAndStorageErrorsPropagate()
    {
        Doc Partial() => new Doc("tokenSuccessCount", 1).Add("recipientUserIds", new BsonArray { "u" }).Add("pendingCounterTracked", true);
        var queue = new Queue(new() { ["first"] = Partial(), ["last"] = Partial().Add("retryCount", 4) });
        var db = queue.Rows.Database();
        const string delay = "MYSCOUTEE_NOTIFICATIONS_INITIAL_BACKOFF_SECONDS", retries = "MYSCOUTEE_NOTIFICATIONS_MAX_RETRIES";
        var oldDelay = Environment.GetEnvironmentVariable(delay);
        var oldRetries = Environment.GetEnvironmentVariable(retries);
        try
        {
            Environment.SetEnvironmentVariable(retries, "0");
            await Delivery.Run(db, false, At);
            Assert.AreEqual("failed", queue.Updates["first"]["$set"]["status"].AsString);
            Assert.IsTrue(queue.Updates["first"]["$set"]["nextRetryAt"].IsBsonNull);
            Environment.SetEnvironmentVariable(retries, null);
            Environment.SetEnvironmentVariable(delay, "3");
            Assert.AreEqual(2, await Delivery.Run(db, false, At));
        }
        finally
        {
            Environment.SetEnvironmentVariable(delay, oldDelay);
            Environment.SetEnvironmentVariable(retries, oldRetries);
        }
        var first = queue.Updates["first"]["$set"];
        Assert.AreEqual("pending", first["status"].AsString);
        Assert.IsTrue(first["pendingCounterTracked"].AsBoolean);
        Assert.AreEqual(1, first["retryCount"].AsInt32);
        var seconds = (DateTimeOffset.Parse(first["nextRetryAt"].AsString) - DateTimeOffset.Parse(first["updatedDate"].AsString)).TotalSeconds;
        Assert.AreEqual(3d, seconds, 1d);
        var last = queue.Updates["last"]["$set"];
        Assert.AreEqual("failed", last["status"].AsString);
        Assert.IsTrue(last["nextRetryAt"].IsBsonNull);
        await Delivery.Run(db, true, At);
        Assert.AreEqual("sent", queue.Updates["first"]["$set"]["status"].AsString);
        foreach (var stage in new[] { "claim", "finish" })
        {
            queue.Fail = stage;
            await Assert.ThrowsAsync<MongoException>(() => Delivery.Run(db, true, At));
        }
    }
}
