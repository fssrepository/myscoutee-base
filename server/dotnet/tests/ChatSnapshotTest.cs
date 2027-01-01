using System.Linq;
using System.Text.Json;
using System.Threading.Tasks;
using Microsoft.AspNetCore.Builder;
using Microsoft.AspNetCore.Http;
using Microsoft.VisualStudio.TestTools.UnitTesting;
using MongoDB.Bson;
using Doc = MongoDB.Bson.BsonDocument;

namespace MyScoutee.Tests;

[TestClass]
public sealed class ChatSnapshotTest
{
    const string Path = "/navigator/chat-access";
    const string Blocked = "/navigator/contacts/blocked";

    static Doc Event(string id, string peer, string status = "pending") => new()
    {
        { "_id", id }, { "eventId", "e" }, { "leftUserId", peer }, { "rightUserId", "b" },
        { "requestedBy", peer }, { "status", status }, { "requestedAtIso", "2026-02-01" }
    };

    static Doc Owner() => new()
    {
        { "userId", "b" }, { "contactRequestsPending", 1 }, { "blockedUserIds", new BsonArray { " z ", 1, "" } }
    };

    [TestMethod]
    public async Task FiltersInvisibleRequestsAndPeersBeforeReturningSortedCards()
    {
        await using var app = WebApplication.CreateSlimBuilder().Build();
        app.MapChats();
        var rows = new MongoRead.Script("chatAccess") {
            Rows = [
                Event("expired", "a").Add("expiresAtIso", "2000-01-01T00:00:00Z"),
                Event("closed", "a", "approved"), Event("outgoing", "b").Set("rightUserId", "a"),
                Event("archived", "a", "archived"),
                new Doc { { "_id", "group" }, { "leftUserId", "b" }, { "rightUserId", "a" }, { "status", "approved" },
                    { "groupChatId", "g" }, { "message", "Hello" }, { "version", 3 }, { "requestedAtIso", "2026-01-01" },
                    { "decidedAtIso", "2026-01-02" } },
                Event("active", "a").Add("expiresAtIso", "2999-01-01T00:00:00Z"),
                Event("missing", "x"), Event("deleted", "deleted"), Event("old", "old"), Event("hidden", "z"),
                Event("blocked", "blocked"), Event("foreign", "foreign")
            ],
            Related = new MongoRead.Script("users") {
                Rows = [
                    new Doc { { "userId", "a" }, { "gender", " woman " }, { "images", new BsonArray { new Doc("private", true) } } },
                    new Doc("userId", "deleted").Add("profileStatus", "DELETED"),
                    new Doc("userId", "old").Add("deletedAtIso", "yesterday"), new Doc("userId", "z"),
                    new Doc("userId", "blocked").Add("blockedUserIds", new BsonArray { " b " }),
                    new Doc("userId", "foreign").Add("workspaceGroupId", "other")
                ]
            }
        };
        var ctx = await rows.Get(app, Path, actor: Owner());
        var result = await JsonSerializer.DeserializeAsync<JsonElement>(ctx.Response.Body);
        Assert.AreEqual(1, rows.Finds);
        Assert.AreEqual(1, rows.Related.Finds);
        Assert.AreEqual(1, result.GetProperty("pendingCount").GetInt32());
        Assert.AreEqual(1, result.GetProperty("blockedCount").GetInt32());
        Assert.AreEqual(0, result.GetProperty("contacts").GetArrayLength());
        Assert.IsFalse(result.TryGetProperty("chat", out _));
        var records = result.GetProperty("records");
        CollectionAssert.AreEqual(new[] { "active", "group" }, records.EnumerateArray().Select(r => r.GetProperty("id").GetString()).ToArray());
        var contact = records[0].GetProperty("contact");
        Assert.AreEqual("woman", contact.GetProperty("gender").GetString());
        Assert.AreEqual("Contact", contact.GetProperty("name").GetString());
        Assert.AreEqual("", contact.GetProperty("avatarUrl").GetString());
        Assert.AreEqual("2026-02-01", contact.GetProperty("updatedAtIso").GetString());
        Assert.AreEqual("e", records[0].GetProperty("eventId").GetString());
        Assert.AreEqual("2026-01-02", records[1].GetProperty("contact").GetProperty("updatedAtIso").GetString());
        Assert.AreEqual("g", records[1].GetProperty("groupChatId").GetString());
        Assert.AreEqual("Hello", records[1].GetProperty("message").GetString());
    }

    static async Task<JsonElement> Put(MongoRead.Script rows, WebApplication app, string target, object command)
    {
        var ctx = await rows.Request(app, "PUT", Path + "/{userId}", actor: Owner(), prepare: request => {
            request.Request.RouteValues["userId"] = target;
            request.Request.Body = new System.IO.MemoryStream(JsonSerializer.SerializeToUtf8Bytes(command));
        });
        return await JsonSerializer.DeserializeAsync<JsonElement>(ctx.Response.Body);
    }

    [TestMethod]
    public async Task OnlyCurrentVisibleRoomAfterCommit()
    {
        await using var app = WebApplication.CreateSlimBuilder().Build();
        app.MapChats();
        var pending = new Doc { { "_id", "pair" }, { "leftUserId", "a" }, { "rightUserId", "b" },
            { "requestedBy", "b" }, { "status", "pending" }, { "version", 3 } };
        var rooms = new MongoRead.Script("chats");
        var users = new MongoRead.Script("users") {
            TransactionRows = [Owner(), new Doc("userId", "a")],
            Rows = [new Doc("userId", "a"), new Doc("userId", "other")], Related = rooms
        };
        var rows = new MongoRead.Script("chatAccess") { TransactionRows = [pending], Related = users };
        Task<JsonElement> Change(string action = "request", string groupChatId = "") =>
            Put(rows, app, " a ", new { action, groupChatId });
        foreach (var field in new Doc { { "requestedBy", "a" }, { "leftUserId", "other" },
            { "eventId", "e" }, { "groupChatId", "other" }, { "status", "rejected" } })
        {
            rows.Rows = [new Doc(pending.Elements).Set(field.Name, field.Value)];
            Assert.IsFalse((await Change()).TryGetProperty("chat", out _));
        }
        rows.Rows = [pending];
        users.Rows[0].Add("blockedUserIds", new BsonArray { "b" });
        Assert.IsFalse((await Change()).TryGetProperty("chat", out _));
        Assert.AreEqual(0, rooms.Finds);
        users.Rows[0].Remove("blockedUserIds");
        var room = new Doc { { "id", "c-contact-YQpi.4" }, { "ownerUserId", "b" }, { "memberIds", new BsonArray { "a", "b" } } };
        rooms.Rows = [room];
        Assert.AreEqual("c-contact-YQpi.4", (await Change()).GetProperty("chat").GetProperty("id").GetString());
        Assert.AreEqual(new Doc { { "id", room["id"] }, { "ownerUserId", "b" }, { "archivedAtIso", BsonNull.Value } }, rooms.Filter);
        rooms.Failure = "find";
        try { await Change(); Assert.Fail("Expected a failed read"); }
        catch (BadHttpRequestException error) { Assert.AreEqual(503, error.StatusCode); }
        rooms.Failure = null;
        pending.Set("status", "approved").Set("requestedBy", "a");
        Assert.IsFalse((await Change("approve")).TryGetProperty("chat", out _));
        rooms.Rows.Add(new Doc(room.Elements).Set("ownerUserId", "a"));
        Assert.AreEqual("c-contact-YQpi.4", (await Change("approve")).GetProperty("chat").GetProperty("id").GetString());
        pending.Set("groupChatId", "g");
        rooms.Rows = [room.Set("id", "g")];
        Assert.AreEqual("g", (await Change("approve", "g")).GetProperty("chat").GetProperty("id").GetString());
        rows.TransactionRows = [new Doc(pending.Elements).Set("status", "rejected")];
        Assert.IsFalse((await Change("reject", "g")).TryGetProperty("chat", out _));
    }

    [TestMethod]
    public async Task InvalidCommandsAndSelfTargetsFailBeforeStorage()
    {
        await using var app = WebApplication.CreateSlimBuilder().Build();
        app.MapChats();
        var rows = new MongoRead.Script("chatAccess");
        foreach (var (target, command, status) in new (string, object, int)[] {
            (" ", new {}, 404), ("b", new {}, 404), ("a", new { action = 1 }, 400),
            ("a", new { message = true }, 400), ("a", new { groupChatId = 0 }, 400), ("a", new { version = false }, 400) })
        {
            try { await Put(rows, app, target, command); Assert.Fail("Unexpected accepted command"); }
            catch (BadHttpRequestException error) { Assert.AreEqual(status, error.StatusCode); }
        }
        Assert.AreEqual(0, rows.Finds);
    }

    [TestMethod]
    public async Task BlockedPagePreservesOrderMissingProfilesAndCursor()
    {
        await using var app = WebApplication.CreateSlimBuilder().Build();
        app.MapChats();
        var owner = Owner().Set("blockedUserIds", new BsonArray { "missing", " a ", "b" });
        var users = new MongoRead.Script("users") {
            Rows = [new Doc { { "userId", "a" }, { "name", " A " }, { "images", new BsonArray { "first", "second" } } }]
        };
        var ctx = await users.Get(app, Blocked, "?limit=2", owner);
        var page = await JsonSerializer.DeserializeAsync<JsonElement>(ctx.Response.Body);
        Assert.AreEqual(3, page.GetProperty("total").GetInt32());
        Assert.AreEqual("2", page.GetProperty("nextCursor").GetString());
        var items = page.GetProperty("items");
        Assert.AreEqual("""{"id":"missing"}""", items[0].GetRawText());
        Assert.AreEqual("A", items[1].GetProperty("name").GetString());
        Assert.AreEqual("first", items[1].GetProperty("avatarUrl").GetString());
        Assert.AreEqual(new BsonArray { "missing", "a" }, users.Filter["userId"]["$in"].AsBsonArray);
        ctx = await users.Get(app, Blocked, "?cursor=3", owner);
        page = await JsonSerializer.DeserializeAsync<JsonElement>(ctx.Response.Body);
        Assert.AreEqual(0, page.GetProperty("items").GetArrayLength());
        Assert.AreEqual(JsonValueKind.Null, page.GetProperty("nextCursor").ValueKind);
        Assert.AreEqual(1, users.Finds);
    }

    [TestMethod]
    public async Task RejectsAnonymousActorsAndUnavailableStorage()
    {
        await using var app = WebApplication.CreateSlimBuilder().Build();
        app.MapChats();
        var rows = new MongoRead.Script("chatAccess") {
            Rows = [Event("active", "a")], Failure = "find",
            Related = new MongoRead.Script("users") { Failure = "find" }
        };
        async Task Rejects(string path, Doc owner, int status)
        {
            try
            {
                await rows.Get(app, path, actor: owner);
                Assert.Fail("Unexpected successful response");
            }
            catch (BadHttpRequestException error) { Assert.AreEqual(status, error.StatusCode); }
        }
        foreach (var id in new[] { "", "anonymousUser" }) await Rejects(Path, new Doc("userId", id), 401);
        Assert.AreEqual(0, rows.Finds);
        await Rejects(Path, Owner(), 503);
        rows.Failure = null;
        await Rejects(Path, Owner(), 503);
        await Rejects(Blocked, Owner(), 503);
        Assert.AreEqual(2, rows.Related.Finds);
    }
}
