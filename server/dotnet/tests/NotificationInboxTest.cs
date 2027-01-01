using System.IO;
using System.Text;
using System.Text.Json;
using System.Threading.Tasks;
using Microsoft.AspNetCore.Builder;
using Microsoft.AspNetCore.Http;
using Microsoft.VisualStudio.TestTools.UnitTesting;
using MongoDB.Bson;
using MongoDB.Driver;
using Doc = MongoDB.Bson.BsonDocument;

namespace MyScoutee.Tests;

[TestClass]
public sealed class NotificationInboxTest
{
    readonly MongoRead.Script users = new("users");
    readonly Doc owner = new("userId", "owner");

    async Task<JsonElement> Request(WebApplication app, string body, string method = "PUT",
        string path = "/notifications/preferences", string query = "?userId=other", string id = null)
    {
        var ctx = await users.Request(app, method, path, query, owner, ctx =>
        {
            if (id != null) ctx.Request.RouteValues["id"] = id;
            ctx.Request.Body = new MemoryStream(Encoding.UTF8.GetBytes(body));
            ctx.Request.ContentLength = ctx.Request.Body.Length;
        });
        return await JsonSerializer.DeserializeAsync<JsonElement>(ctx.Response.Body);
    }

    [TestMethod]
    public async Task PreferencesRequireTypedBooleanAndAuthenticatedOwner()
    {
        await using var app = WebApplication.CreateSlimBuilder().Build();
        app.MapInbox();
        foreach (var input in new[] { "{", "{}", """{"muted":true} {}""", """{"muted":"false"}""",
            """{"muted":1}""", """{"muted":null}""" })
            Assert.AreEqual(400, (await Assert.ThrowsAsync<BadHttpRequestException>(() => Request(app, input))).StatusCode);
        owner["userId"] = " ";
        Assert.AreEqual(401, (await Assert.ThrowsAsync<BadHttpRequestException>(() => Request(app, """{"muted":true}"""))).StatusCode);
    }

    [TestMethod]
    public async Task PreferencesIgnoreSuppliedIdentitiesAndPropagateStorageFailures()
    {
        await using var app = WebApplication.CreateSlimBuilder().Build();
        app.MapInbox();
        var writes = 0;
        foreach (var muted in new[] { true, false })
        {
            users.Update = (key, change) =>
            {
                Assert.AreEqual(owner, key);
                Assert.AreEqual(new Doc("$set", new Doc("notificationPreferences.muted", muted)), change);
                writes++;
                return new UpdateResult.Acknowledged(1, 1, null);
            };
            var result = await Request(app, JsonSerializer.Serialize(new { userId = "other", muted }));
            Assert.AreEqual(muted, result.GetProperty("muted").GetBoolean());
        }
        Assert.AreEqual(2, writes);
        users.Update = (_, _) => throw new MongoException("write");
        var failure = await Assert.ThrowsAsync<BadHttpRequestException>(() => Request(app, """{"muted":true}"""));
        Assert.AreEqual(503, failure.StatusCode);
    }
    Task<JsonElement> Read(WebApplication app, string id = " n ") =>
        Request(app, "", "POST", "/notifications/{id}/read", id: id);

    [TestMethod]
    public async Task ReadUpdatesOnlyUnreadVisibleRowsAndReturnsTheLatestSender()
    {
        await using var app = WebApplication.CreateSlimBuilder().Build();
        app.MapInbox();
        var rows = users.Related = new MongoRead.Script("userNotifications") { Total = 4000000000L };
        var record = new Doc("_id", "n").Add("senderUserId", "sender").Add("revision", 4000000000L)
            .Add("readAtIso", " now ").Add("payload", new Doc("senderName", " old ").Add("senderAvatarUrl", " /old "));
        rows.Rows = [record];
        users.Rows = [new Doc("userId", "sender").Add("name", " Ada ").Add("images", new BsonArray { BsonNull.Value, " ", " /photo " })];
        var visible = new Doc("recipientUserId", "owner").Add("hiddenByBlock", new Doc("$ne", true));
        var match = new Doc(visible.Elements).Add("_id", "n");
        var writes = 0;
        rows.FindAndUpdate = (filter, pipeline, options) =>
        {
            Assert.AreEqual(new Doc(match.Elements).Add("readAtIso", BsonNull.Value), filter);
            Assert.AreEqual(ReturnDocument.After, options.ReturnDocument);
            var fields = pipeline[0]["$set"];
            Assert.AreEqual(new Doc("$literal", "owner"), fields["updatedUser"]);
            Assert.AreEqual(fields["readAtIso"], fields["updatedDate"]);
            Assert.AreEqual(new Doc("$add", new BsonArray { new Doc("$ifNull", new BsonArray { "$revision", 1 }), 1 }), fields["revision"]);
            return writes == 0 ? record : null;
        };
        users.Update = (key, change) =>
        {
            Assert.AreEqual(owner, key);
            Assert.AreEqual(new Doc("$inc", new Doc("activities.notifications", -1)), change);
            writes++;
            return new UpdateResult.Acknowledged(1, 1, null);
        };
        foreach (var (name, image, count) in new[] { ("Ada", "/photo", int.MaxValue), ("old", "/old", 4) })
        {
            var reply = await Read(app);
            var item = reply.GetProperty("notification");
            Assert.AreEqual(count, reply.GetProperty("unreadCount").GetInt32());
            Assert.AreEqual(name, item.GetProperty("senderName").GetString());
            Assert.AreEqual(image, item.GetProperty("senderAvatarUrl").GetString());
            Assert.AreEqual("now", item.GetProperty("readAtIso").GetString());
            Assert.AreEqual(4000000000L, item.GetProperty("revision").GetInt64());
            Assert.AreEqual(1, item.GetProperty("occurrenceCount").GetInt32());
            Assert.AreEqual(new Doc(visible.Elements).Add("readAtIso", BsonNull.Value), rows.CountFilter);
            users.Rows = [];
            rows.Total = 4;
        }
        Assert.AreEqual(1, writes);
        Assert.AreEqual(1, rows.Finds);
        Assert.AreEqual(match, rows.Filter);
    }

    [TestMethod]
    public async Task FailedOrMissingReadsStopBeforeAnotherDecrement()
    {
        await using var app = WebApplication.CreateSlimBuilder().Build();
        app.MapInbox();
        var rows = users.Related = new MongoRead.Script("userNotifications") { Total = 0 };
        async Task Reject(int status, string id = "n") =>
            Assert.AreEqual(status, (await Assert.ThrowsAsync<BadHttpRequestException>(() => Read(app, id))).StatusCode);
        await Reject(400, " ");
        rows.FindAndUpdate = (_, _, _) => throw new MongoException("update");
        await Reject(503);
        rows.FindAndUpdate = (_, _, _) => null;
        await Reject(404);
        rows.Rows = [new Doc("_id", "n")];
        foreach (var stage in new[] { "find", "count" })
        {
            rows.Failure = stage;
            await Reject(503);
        }
        rows.Failure = null;
        var item = (await Read(app)).GetProperty("notification");
        foreach (var field in new[] { "senderName", "senderAvatarUrl", "senderUserId", "readAtIso" })
            Assert.AreEqual(JsonValueKind.Null, item.GetProperty(field).ValueKind);
        Assert.AreEqual(1, item.GetProperty("revision").GetInt32());
        rows.Rows[0]["revision"] = 3;
        var legacy = (await Read(app)).GetProperty("notification");
        Assert.AreEqual(3, legacy.GetProperty("revision").GetInt32());
        rows.FindAndUpdate = (_, _, _) => rows.Rows[0];
        users.Update = (_, _) => throw new MongoException("counter");
        await Reject(503);
    }
}
