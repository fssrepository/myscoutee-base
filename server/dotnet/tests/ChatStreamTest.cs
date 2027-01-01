using System.Text.Json;
using System.Linq;
using System.Collections.Generic;
using System.Reflection;
using System.Runtime.CompilerServices;
using Microsoft.AspNetCore.Http;
using Microsoft.Extensions.DependencyInjection;
using StackExchange.Redis;
using System.Threading.Tasks;
using Microsoft.VisualStudio.TestTools.UnitTesting;
using MongoDB.Bson;
using Doc = MongoDB.Bson.BsonDocument;

namespace MyScoutee.Tests;

[TestClass]
public sealed class ChatStreamTest
{
    [TestMethod]
    public async Task DeliveryIsolatesBothBlockDirectionsAndLimitsContactRecipients()
    {
        var users = new MongoRead.Script("users")
        {
            Rows = [
                new Doc("userId", "s").Add("blockedUserIds", new BsonArray { "c", "outside" }),
                new Doc("userId", "a").Add("blockedUserIds", new BsonArray { "s" }),
                new Doc("userId", "b"), new Doc("userId", "c"),
                new Doc("userId", "other").Add("blockedUserIds", new BsonArray { "b" })
            ]
        };
        var copies = new[] { "a", "b", "c" }.Select(id => new Doc("ownerUserId", id)
            .Add("channelType", "contact").Add("memberIds", new BsonArray { "other" })).ToList();
        var message = new Doc("chatId", "room").Add("id", "m").Add("sender", "Alex")
            .Add("senderAvatar", new Doc("id", "s")).Add("text", "shared").Add("clientId", "private");
        var db = users.Database();
        var (view, published) = await Messages.MessageDelivery(db, message, users.Rows[1], copies);
        Assert.AreEqual(1, users.Finds);
        Assert.AreEqual(5, users.Filter["userId"]["$in"].AsBsonArray.Count);
        var e = Doc.Parse(JsonSerializer.Serialize(published));
        Assert.IsFalse(e.Contains("mine"));
        Assert.AreEqual(3, e["recipientIds"].AsBsonDocument.ElementCount);
        Assert.AreEqual(2, e["viewerMessages"].AsBsonDocument.ElementCount);
        Assert.AreEqual(true, view["senderHidden"]);
        Assert.AreEqual("", view["clientId"]);
        foreach (var id in new[] { "a", "c" })
            Assert.AreEqual(JsonSerializer.Serialize(view), JsonSerializer.Serialize(ChatRooms.Frame(e, id)["message"]));
        var regular = JsonSerializer.SerializeToElement(ChatRooms.Frame(e, "b"));
        Assert.AreEqual("Alex", regular.GetProperty("message").GetProperty("senderName").GetString());
        Assert.IsNull(ChatRooms.Frame(e, "other"));
        var (_, ordinary) = await Messages.MessageDelivery(db, message, users.Rows[2], []);
        Assert.IsFalse(ordinary.ContainsKey("viewerMessages"));
        Assert.IsFalse(ordinary.ContainsKey("recipientIds"));
    }

    [TestMethod]
    public void OnlyTheSelectedViewIsSent()
    {
        var message = Doc.Parse("""
            {"type":"message","chatId":"room","senderId":"s","senderName":"Alex","text":"shared",
             "viewerMessages":{"a":{"senderHidden":true,"text":"masked","mine":false}},
             "recipientIds":{"a":true,"b":true,"s":true,"c":false}}
            """);
        foreach (var id in new[] { "a", "b", "s" })
        {
            var json = JsonSerializer.SerializeToElement(ChatRooms.Frame(message, id));
            var view = json.GetProperty("message");
            Assert.AreEqual(id == "s", view.GetProperty("mine").GetBoolean());
            Assert.AreEqual(id == "a" ? "masked" : "shared", view.GetProperty("text").GetString());
            Assert.AreEqual(id != "a", view.TryGetProperty("senderName", out _));
            Assert.IsFalse(view.TryGetProperty("viewerMessages", out _));
            Assert.IsFalse(view.TryGetProperty("recipientIds", out _));
        }
        Assert.IsNull(ChatRooms.Frame(message, "c"));
        Assert.IsNull(ChatRooms.Frame(message, "other"));
    }

    [TestMethod]
    public async Task ActivityChecksBothBlockDirectionsAndFailsClosed()
    {
        var users = new MongoRead.Script("users")
        {
            Rows = [new Doc("userId", "s").Add("blockedUserIds", new BsonArray { "a" }),
                new Doc("userId", "b").Add("blockedUserIds", new BsonArray { "s" })]
        };
        var db = users.Database();
        var rooms = new[] { "s", "a", "b", "c" }.Select(id => new Doc("ownerUserId", id).Add("channelType", "contact")).ToList();
        Assert.AreEqual(0, (await Messages.ActivityRecipients(db, [], "s")).Count);
        Assert.AreEqual(2, (await Messages.ActivityRecipients(db, rooms[..2], "s")).Count);
        Assert.AreEqual(0, users.Finds);
        var visible = await Messages.ActivityRecipients(db, rooms, "s");
        CollectionAssert.AreEquivalent(new[] { "s", "c" }, visible.Keys.ToArray());
        var filter = users.Filter["$or"][1];
        Assert.AreEqual("s", filter["blockedUserIds"].AsString);
        Assert.AreEqual(4, filter["userId"]["$in"].AsBsonArray.Count);
        rooms[0]["contactGroup"] = true;
        Assert.AreEqual("s", (await Messages.ActivityRecipients(db, rooms[..2], "s")).Keys.Single());
        rooms[0]["channelType"] = "event";
        users.Failure = "find";
        Assert.AreEqual(0, (await Messages.ActivityRecipients(db, rooms, "s")).Count);
    }

    [TestMethod]
    public async Task PublishChecksTheAudienceBeforeWritingToRedis()
    {
        var users = new MongoRead.Script("users")
        {
            Rows = [new Doc("userId", "a").Add("blockedUserIds", new BsonArray { "s" })]
        };
        var writes = new List<object[]>();
        var redis = MongoRead.Mock<IDatabase>((method, args) =>
        {
            Assert.AreEqual("ExecuteAsync", method.Name);
            Assert.AreEqual("XADD", args[0]);
            writes.Add((object[])args[1]);
            return Task.FromResult<RedisResult>(null);
        });
        var connection = MongoRead.Mock<IConnectionMultiplexer>((method, _) =>
        {
            Assert.AreEqual("GetDatabase", method.Name);
            return redis;
        });
        var store = (Bootstrap.Store)RuntimeHelpers.GetUninitializedObject(typeof(Bootstrap.Store));
        typeof(Bootstrap.Store).GetField("<Redis>k__BackingField", BindingFlags.NonPublic | BindingFlags.Instance)
            .SetValue(store, connection);
        using var services = new ServiceCollection().AddSingleton(store).BuildServiceProvider();
        var ctx = new DefaultHttpContext { RequestServices = services };
        ctx.Items[typeof(Clients)] = users.Database();
        ctx.Request.Headers["X-App-Session-Kind"] = "demo";
        var rooms = new List<Doc> { new("ownerUserId", "s"), new("ownerUserId", "a") };
        var activity = new Dictionary<string, object> { ["type"] = "typing", ["chatId"] = "room", ["senderId"] = "s" };
        await Messages.Publish(ctx, activity, rooms);
        users.Failure = "find";
        await Messages.Publish(ctx, activity, rooms);
        await Messages.Publish(ctx, new() { ["senderId"] = null }, rooms);
        await Messages.Publish(ctx, new() { ["type"] = "message" });
        Assert.AreEqual(2, writes.Count);
        Assert.AreEqual(Messages.Stream, writes[0][0]);
        Assert.AreEqual("true", writes[0][8]);
        var payload = Doc.Parse((string)writes[0][6]);
        Assert.AreEqual(new Doc("s", true), payload["recipientIds"]);
    }

    [TestMethod]
    public void ReceiptsAndTypingRespectTheRecipientList()
    {
        var e = new Doc("type", "read").Add("chatId", "room").Add("messageIds", new BsonArray { "m" })
            .Add("recipientIds", new Doc("b", true));
        Assert.IsNull(ChatRooms.Frame(e, "a"));
        var receipt = JsonSerializer.SerializeToElement(ChatRooms.Frame(e, "b"));
        Assert.AreEqual("m", receipt.GetProperty("read").GetProperty("messageIds")[0].GetString());
        e.Remove("recipientIds");
        e["type"] = "typing";
        e["typing"] = true;
        Assert.IsTrue(JsonSerializer.SerializeToElement(ChatRooms.Frame(e, "a")).GetProperty("typing").GetProperty("typing").GetBoolean());
    }
}
