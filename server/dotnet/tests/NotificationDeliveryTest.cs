using System;
using System.Collections.Generic;
using System.Linq;
using System.Reflection;
using System.Text.Json;
using System.Threading.Tasks;
using Microsoft.Extensions.DependencyInjection;
using Microsoft.VisualStudio.TestTools.UnitTesting;
using MongoDB.Bson;
using MongoDB.Driver;
using Doc = MongoDB.Bson.BsonDocument;

namespace MyScoutee.Tests;

[TestClass]
public sealed class NotificationDeliveryTest
{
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
    public async Task OnlySavedDeviceChoicesAndLegacyOwnersReachTheLookup()
    {
        Doc Saved() => new Doc("firebaseDeliveryRequested", true).Add("recipientUserIds", new BsonArray { "later" });
        var items = new Dictionary<string, Doc> {
            ["lost"] = null, ["missing"] = Saved(), ["empty"] = Saved().Add("firebaseDevices", new Doc("later", new Doc())),
            ["disabled"] = new Doc("firebaseDeliveryRequested", false),
            ["selected"] = Saved().Add("firebaseDevices", new Doc("empty", new Doc()).Add("owner", new Doc("phone", "saved"))),
            ["old"] = new Doc("recipientUserIds", new BsonArray { "legacy" }).Add("deliveryStrategy", "topic").Add("topicName", " ")
        };
        var queue = new Queue(items);
        Assert.AreEqual(5, await Delivery.Run(queue.Rows.Database(), false, At));
        CollectionAssert.AreEqual(items.Keys.ToArray(), queue.Claims);
        CollectionAssert.AreEqual(new[] { "owner", "legacy" }, queue.Reads);
        Assert.AreEqual(5, queue.Updates.Count);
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
        Assert.AreEqual(2, await Delivery.Run(db, false, At));
        var first = queue.Updates["first"]["$set"];
        Assert.AreEqual("pending", first["status"].AsString);
        Assert.IsTrue(first["pendingCounterTracked"].AsBoolean);
        Assert.AreEqual(1, first["retryCount"].AsInt32);
        Assert.IsTrue(first["nextRetryAt"].IsString);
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
