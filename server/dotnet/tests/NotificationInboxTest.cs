using System;
using System.IO;
using System.Linq;
using System.Text;
using System.Text.Json;
using System.Threading.Tasks;
using Microsoft.AspNetCore.Builder;
using Microsoft.AspNetCore.Http;
using Microsoft.AspNetCore.WebUtilities;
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

    Task<JsonElement> Page(WebApplication app, string query) => Request(app, "", "GET", "/notifications", "?" + query);

    const string Date = "2026-03-01T10:00:00.123456789Z";
    static string Cursor(string raw) => WebEncoders.Base64UrlEncode(Encoding.UTF8.GetBytes(raw));

    [TestMethod]
    public async Task InvalidPageLimitsAndCursorsFailBeforeStorage()
    {
        await using var app = WebApplication.CreateSlimBuilder().Build();
        app.MapInbox();
        var rows = users.Related = new MongoRead.Script("userNotifications");
        async Task Reject(string query) =>
            Assert.AreEqual(400, (await Assert.ThrowsAsync<BadHttpRequestException>(() => Page(app, query))).StatusCode, query);
        foreach (var raw in new[] { "new", "new\nbad\nn", "new\n2026-03-01T10:00:00\nn", "new\n2026-02-30T00:00:00Z\nn",
            "new\nnow\nn\nmore", $"new\n{Date}\n ", $"all\n{Date}\nn" })
            await Reject("cursor=" + Cursor(raw));
        foreach (var query in new[] { "bucket=invalid", "limit=abc", "cursor=x", "cursor==", "cursor=bad!" })
            await Reject(query);
        Assert.AreEqual(0, rows.Counts);
    }

    [TestMethod]
    public async Task PageUsesTimestampAndIdWithinTheRequestedWorkspace()
    {
        await using var app = WebApplication.CreateSlimBuilder().Build();
        app.MapInbox();
        var rows = users.Related = new MongoRead.Script("userNotifications") { Total = 4000000000L };
        var last = new Doc("_id", "-").Add("createdDate", Date);
        rows.Rows = [new Doc("_id", "0").Add("createdDate", Date), last];
        var first = await Page(app, "bucket=ALL&workspace=main&limit=0");
        Assert.AreEqual(Cursor($"all\n{Date}\n0"), first.GetProperty("nextCursor").GetString());
        Assert.AreEqual(1, first.GetProperty("records").GetArrayLength());
        Assert.AreEqual(int.MaxValue, first.GetProperty("unreadCount").GetInt32());
        Assert.AreEqual(2, rows.Options.Limit);
        Assert.IsTrue(rows.Filter["payload.workspaceGroupId"].IsBsonNull);
        Assert.IsFalse(rows.Filter.Contains("readAtIso"));
        rows.Rows = [last];
        var next = await Page(app, "bucket=all&workspace=w&limit=99&cursor=" + Cursor($" All \n{Date}\n 0 ") + "=");
        Assert.AreEqual(JsonValueKind.Null, next.GetProperty("nextCursor").ValueKind);
        Assert.AreEqual("-", next.GetProperty("records")[0].GetProperty("id").GetString());
        Assert.AreEqual(51, rows.Options.Limit);
        Assert.AreEqual("w", rows.Filter["payload.workspaceGroupId"].AsString);
        Assert.AreEqual(new Doc("createdDate", Date).Add("_id", new Doc("$lt", "0")), rows.Filter["$or"][1]);
        await Page(app, "limit=");
        Assert.AreEqual(21, rows.Options.Limit);
        Assert.IsTrue(rows.Filter["readAtIso"].IsBsonNull);
        rows.Failure = "find";
        Assert.AreEqual(503, (await Assert.ThrowsAsync<BadHttpRequestException>(() => Page(app, ""))).StatusCode);
    }

    Task<JsonElement> Sync(WebApplication app, object input) =>
        Request(app, input as string ?? JsonSerializer.Serialize(input), "POST", "/notifications/sync");

    [TestMethod]
    public async Task SyncValidatesItemsBeforeStorageAndCountsOnlyNonblankIds()
    {
        await using var app = WebApplication.CreateSlimBuilder().Build();
        app.MapInbox();
        var rows = users.Related = new MongoRead.Script("userNotifications") { Total = 0 };
        foreach (var input in new object[] { "{", "{} {}", "[]", "4", new { bucket = 1 }, new { workspace = false },
            new { limit = "1" }, new { loadedTail = Array.Empty<int>() }, new { loadedTail = new { id = true } },
            new { knownItems = new { } }, new { knownItems = new[] { 1 } }, new { knownItems = new[] { new { id = 1 } } },
            new { knownItems = new[] { new { revision = "2" } } }, new { knownItems = Enumerable.Repeat(new { id = "n" }, 501) } })
            Assert.AreEqual(400, (await Assert.ThrowsAsync<BadHttpRequestException>(() => Sync(app, input))).StatusCode);
        Assert.AreEqual(0, rows.Counts);
        Assert.AreEqual(0, rows.Finds);
        object[] known = [null, new { id = " " }, .. Enumerable.Repeat(new { id = "0" }, 500)];
        var valid = await Sync(app, new { knownItems = known });
        Assert.AreEqual("0", valid.GetProperty("removedIds")[0].GetString());
        Assert.AreEqual(500, rows.Options.Limit);
        await Sync(app, "null");
        Assert.AreEqual(20, rows.Options.Limit);
    }

    [TestMethod]
    public async Task SyncKeepsRequestedOrderAndRemovesReadAndMovedItems()
    {
        await using var app = WebApplication.CreateSlimBuilder().Build();
        app.MapInbox();
        var rows = users.Related = new MongoRead.Script("userNotifications") { Total = 3 };
        static Doc Row(string id, long revision, string group = "g") =>
            new Doc("_id", id).Add("revision", revision).Add("payload", new Doc("workspaceGroupId", group));
        Doc visible = null;
        rows.SelectRows = filter =>
        {
            if (!filter.Contains("_id")) return [Row("new", 1), Row("edited", 4)];
            visible = filter;
            return [Row("later", 3), Row("same", 4000000000), Row("other", 2, "h"),
                Row("read", 1).Add("readAtIso", Date), Row("edited", 2)];
        };
        object[] known = [.. new[] { " edited ", "later", "0", "other", "read", "edited", " " }.Select(id => new { id }),
            new { id = "same", revision = 4000000000L }];
        var result = await Sync(app, new { workspace = "g", knownItems = known, loadedTail = new { id = "0", createdAtIso = Date } });
        CollectionAssert.AreEqual(new[] { "0", "other", "read" },
            result.GetProperty("removedIds").EnumerateArray().Select(i => i.GetString()).ToArray());
        var changed = result.GetProperty("upserts").EnumerateArray().ToArray();
        CollectionAssert.AreEqual(new[] { "edited", "later", "new" }, changed.Select(i => i.GetProperty("id").GetString()).ToArray());
        CollectionAssert.AreEqual(new[] { 4, 3, 1 }, changed.Select(i => i.GetProperty("revision").GetInt32()).ToArray());
        Assert.AreEqual(27, rows.Options.Limit);
        Assert.AreEqual(new Doc("recipientUserId", "owner").Add("hiddenByBlock", new Doc("$ne", true))
            .Add("_id", new Doc("$in", new BsonArray { "edited", "later", "0", "other", "read", "same" })), visible);
        Assert.AreEqual(new Doc("createdDate", Date).Add("_id", new Doc("$gte", "0")), rows.Filter["$or"][1]);
        rows.SelectRows = filter => filter.Contains("_id") ? [Row("read", 2, "").Add("readAtIso", Date), Row("moved", 2)] : [];
        var main = await Sync(app, new { workspace = "main", bucket = "all", knownItems = new[] { new { id = "read" }, new { id = "moved" } } });
        Assert.AreEqual("moved", main.GetProperty("removedIds")[0].GetString());
        Assert.AreEqual("read", main.GetProperty("upserts")[0].GetProperty("id").GetString());
    }

    [TestMethod]
    public async Task LegacyObjectIdsAreConvertedAndIncompleteTailsAreIgnored()
    {
        await using var app = WebApplication.CreateSlimBuilder().Build();
        app.MapInbox();
        const string id = "507f1f77bcf86cd799439011";
        var rows = users.Related = new MongoRead.Script("userNotifications") { Total = 1 };
        rows.SelectRows = filter =>
        {
            if (!filter.Contains("_id")) return [new Doc("_id", "legacy")];
            Assert.AreEqual(ObjectId.Parse(id), filter["_id"]["$in"][0].AsObjectId);
            return [];
        };
        var result = await Sync(app, new { knownItems = new[] { new { id } }, loadedTail = new { createdAtIso = Date } });
        Assert.IsFalse(rows.Filter.Contains("$or"));
        Assert.AreEqual(id, result.GetProperty("removedIds")[0].GetString());
        Assert.AreEqual(1, result.GetProperty("upserts")[0].GetProperty("revision").GetInt32());
    }
}
