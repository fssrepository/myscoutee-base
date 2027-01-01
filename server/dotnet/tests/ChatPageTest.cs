using System;
using System.Text.Json;
using System.Threading.Tasks;
using Microsoft.AspNetCore.Builder;
using Microsoft.AspNetCore.Http;
using Microsoft.VisualStudio.TestTools.UnitTesting;
using MongoDB.Bson;
using Doc = MongoDB.Bson.BsonDocument;

namespace MyScoutee.Tests;

[TestClass]
public sealed class ChatPageTest
{
    const string Path = Chats.Root + "/page";

    static Doc Owner() => new Doc("userId", "me").Add("activities", new Doc("chats", 7));

    [TestMethod]
    public async Task MemberCursorKeepsFullRosterFiltersAndSkipsMissingOrPendingMembers()
    {
        await using var app = WebApplication.CreateSlimBuilder().Build();
        app.MapChats();
        var owner = Owner().Add("blockedUserIds", new BsonArray { " z " });
        var room = new Doc("ownerUserId", "me").Add("id", "r").Add("memberIds", new BsonArray { " me ", "b", "b", "", "c", "z" });
        var users = new MongoRead.Script("users") {
            Total = 3,
            Rows = [new Doc("userId", "b").Add("name", " 🌍 Bob Jones ").Add("gender", " WOMAN ")
                .Add("images", new BsonArray { BsonNull.Value, " ", " image " }), new Doc("userId", "c")]
        };
        var rooms = new MongoRead.Script("chats") { Rows = [room], Related = users };
        async Task<JsonElement> Read(string query)
        {
            var ctx = await rooms.Get(app, Chats.Root + "/{id}/members/page", "?userId=me" + query, owner,
                req => req.Request.RouteValues["id"] = "r");
            return await JsonSerializer.DeserializeAsync<JsonElement>(ctx.Response.Body);
        }
        var result = await Read("&limit=1&cursor=" + Uri.EscapeDataString("""{"id":"a"}"""));
        Assert.AreEqual(3, result.GetProperty("total").GetInt32());
        Assert.AreEqual("""{"id":"b"}""", result.GetProperty("nextCursor").GetString());
        var item = result.GetProperty("items")[0];
        Assert.AreEqual("🌍B", item.GetProperty("initials").GetString());
        Assert.AreEqual("woman", item.GetProperty("gender").GetString());
        Assert.AreEqual("image", item.GetProperty("imageUrl").GetString());
        var match = users.Filter["$and"][0];
        Assert.AreEqual(new BsonArray { "me", "b", "c", "z" }, match["userId"]["$in"]);
        Assert.AreEqual(new BsonArray { "z" }, match["userId"]["$nin"]);
        Assert.AreEqual("me", match["blockedUserIds"]["$ne"].AsString);
        Assert.AreEqual("a", users.Filter["$and"][1]["userId"]["$gt"].AsString);
        Assert.AreEqual(2, users.Options.Limit);
        Assert.AreEqual(1, users.Counts);
        users.Rows = [new Doc("userId", "c"), new Doc("userId", "d").Add("initials", "DD")];
        result = await Read("");
        Assert.AreEqual("C", result.GetProperty("items")[0].GetProperty("initials").GetString());
        Assert.AreEqual("DD", result.GetProperty("items")[1].GetProperty("initials").GetString());
        users.Failure = "find";
        try { await Read(""); Assert.Fail("Unexpected room access"); }
        catch (BadHttpRequestException error) { Assert.AreEqual(503, error.StatusCode); }
        Assert.AreEqual(0, (await Read("&pendingOnly=true")).GetProperty("total").GetInt32());
        room.Remove("memberIds");
        Assert.AreEqual(0, (await Read("")).GetProperty("total").GetInt32());
        Assert.AreEqual(3, users.Finds);
    }

    [TestMethod]
    public async Task RoomReadFailuresReturnServiceUnavailable()
    {
        await using var app = WebApplication.CreateSlimBuilder().Build();
        app.MapChats();
        var rows = new MongoRead.Script("chats") { Failure = "find" };
        foreach (var route in new[] { "", "/page", "/by-id/{id}", "/{id}/members/page", "/{id}/header-sync" })
        {
            try
            {
                await rows.Get(app, Chats.Root + route, "?userId=me", Owner(), req => req.Request.RouteValues["id"] = "r");
                Assert.Fail("Unexpected successful read");
            }
            catch (BadHttpRequestException error) { Assert.AreEqual(503, error.StatusCode); }
        }
    }

    [TestMethod]
    public async Task CombinedContextsKeepOwnerDatesAndStableOrdering()
    {
        await using var app = WebApplication.CreateSlimBuilder().Build();
        app.MapChats();
        var rows = new MongoRead.Script("chats") { Rows = [new Doc("id", "a").Add("title", " Ada ")] };
        var ctx = await rows.Get(app, Path, "?userId=me&contextFilter=+contacts,appSupport,unknown+&cursor=+2+&limit=110" +
            "&sort=Relevance&sortDirection=ASC&rangeStartIso=+2026-03-01+&rangeEndIso=2026-04-01", Owner());
        using var json = await JsonDocument.ParseAsync(ctx.Response.Body);
        Assert.AreEqual(7, json.RootElement.GetProperty("chats").GetInt32());
        Assert.AreEqual(3, json.RootElement.GetProperty("total").GetInt32());
        Assert.AreEqual("Ada", json.RootElement.GetProperty("items")[0].GetProperty("title").GetString());
        Assert.IsNull(json.RootElement.GetProperty("nextCursor").GetString());
        Assert.AreEqual(new Doc {
            { "ownerUserId", "me" }, { "archivedAtIso", BsonNull.Value },
            { "channelType", new Doc("$in", new BsonArray { "contact", "appSupport", "supportCase" }) },
            { "dateIso", new Doc("$gte", "2026-03-01").Add("$lte", "2026-04-01") }
        }, rows.Filter);
        Assert.AreEqual(100, rows.Options.Limit);
        Assert.AreEqual(2, rows.Options.Skip);
        Assert.AreEqual(new Doc("unread", 1).Add("dateIso", -1).Add("id", 1), rows.Options.Sort.Render(rows.Render));
        await rows.Get(app, Path, "?userId=me&contextFilter=contacts", Owner());
        Assert.AreEqual("contact", rows.Filter["channelType"].AsString);
        await rows.Get(app, Chats.Root, "?userId=me&contextFilter=service&limit=1", Owner());
        Assert.AreEqual(new BsonArray { "appSupport", "supportCase" }, rows.Filter["channelType"]["$in"]);
        Assert.AreEqual(100, rows.Options.Limit);
        Assert.AreEqual(0, rows.Counts);
    }

    [TestMethod]
    public void InvalidOffsetsAndCursorFieldsFallBackToFirstPage()
    {
        var ctx = new DefaultHttpContext();
        foreach (var cursor in new[] { "-2", "2147483648", "1.2", "garbage", "" })
        {
            ctx.Request.QueryString = new QueryString("?limit=-1&cursor=" + cursor);
            Assert.AreEqual((0, 10), Chats.Bounds(ctx));
        }
        foreach (var raw in new[] { "{", "{}", """{"id":1}""", """{"id":"a","at":1}""", """{"id":"a","unread":2147483648}""" })
            Assert.IsNull(Chats.ReadCursor(raw));
        var page = Chats.Page([new()], 7, long.MaxValue);
        Assert.AreEqual((long)int.MaxValue, page["total"]);
        Assert.AreEqual("8", page["nextCursor"]);
    }

    [TestMethod]
    public async Task MissingDateOnlyUsesNumericCursorOnFirstPage()
    {
        await using var app = WebApplication.CreateSlimBuilder().Build();
        app.MapChats();
        const string anchor = """{"id":"a","at":"when","unread":2}""";
        foreach (var seek in new[] { false, true })
        foreach (var dated in new[] { false, true })
        {
            var item = new Doc("id", "a");
            if (dated) item.Add("dateIso", "when").Add("unread", 2);
            var rows = new MongoRead.Script("chats") { Total = long.MaxValue, Rows = [item] };
            if (seek) rows.Rows.Add(new Doc("id", "b"));
            var ctx = await rows.Get(app, Path, "?userId=me&limit=1&cursor=" + (seek ? Uri.EscapeDataString(anchor) : ""), Owner());
            using var json = await JsonDocument.ParseAsync(ctx.Response.Body);
            Assert.AreEqual(int.MaxValue, json.RootElement.GetProperty("total").GetInt32());
            Assert.AreEqual(1, json.RootElement.GetProperty("items").GetArrayLength());
            Assert.AreEqual(dated ? anchor : seek ? null : "1", json.RootElement.GetProperty("nextCursor").GetString());
            Assert.AreEqual(seek ? 2 : 1, rows.Options.Limit);
        }
    }

    [TestMethod]
    public async Task ContinuationsRespectTiesAndMissingUnreadValues()
    {
        await using var app = WebApplication.CreateSlimBuilder().Build();
        app.MapChats();
        foreach (var asc in new[] { true, false })
        foreach (var unread in new int?[] { null, 2 })
        {
            var rows = new MongoRead.Script("chats") { Total = 8, Rows = [new Doc("id", "b")] };
            var cursor = Uri.EscapeDataString(JsonSerializer.Serialize(new Chats.Anchor("a", "d", unread)));
            var query = "?userId=me&cursor=" + cursor + "&sortDirection=" + (asc ? "asc" : "desc");
            var ctx = await rows.Get(app, Path, query + "&secondaryFilter=RELEVANT", Owner());
            using var json = await JsonDocument.ParseAsync(ctx.Response.Body);
            Assert.IsNull(json.RootElement.GetProperty("nextCursor").GetString());
            var choices = rows.Filter["$and"][1]["$or"].AsBsonArray;
            var op = asc ? "$gt" : "$lt";
            Assert.AreEqual("a", choices[1]["id"]["$gt"].AsString);
            if (unread.HasValue)
            {
                Assert.AreEqual(2, choices[2]["unread"][op].AsInt32);
                if (!asc) Assert.IsTrue(choices[3]["unread"].IsBsonNull);
            }
            else if (asc) Assert.IsTrue(choices[2]["unread"]["$ne"].IsBsonNull);
            else Assert.AreEqual(2, choices.Count);
            await rows.Get(app, Path, query, Owner());
            Assert.AreEqual("d", rows.Filter["$and"][1]["$or"][0]["dateIso"][op].AsString);
        }
    }
}
