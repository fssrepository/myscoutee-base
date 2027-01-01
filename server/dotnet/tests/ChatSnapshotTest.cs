using System.Linq;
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
public sealed class ChatSnapshotTest
{
    const string Path = "/navigator/chat-access";
    const string Blocked = "/navigator/contacts/blocked";

    [TestMethod]
    public async Task ChatQueriesValidateBeforeRoomReadsAndUseSigned64BitRevisions()
    {
        await using var app = WebApplication.CreateSlimBuilder().Build();
        app.MapChats();
        app.MapMessages();
        var rooms = new MongoRead.Script("chats") {
            Related = new MongoRead.Script("users") { Rows = [Owner()] },
            Rows = [new Doc("id", "room").Add("ownerUserId", "b").Add("revision", 3).Add("memberIds", new BsonArray { "b" })]
        };
        const string page = "/activities/chats/page";
        const string members = "/activities/chats/{id}/members/page";
        const string header = "/activities/chats/{id}/header-sync";
        async Task<JsonElement> Read(string path, string param)
        {
            var ctx = await rooms.Get(app, path, "?userId=b&" + param, Owner(), req => req.Request.RouteValues["id"] = "room");
            return await JsonSerializer.DeserializeAsync<JsonElement>(ctx.Response.Body);
        }
        foreach (var (path, param) in new[] {
            (page, "pendingOnly=x"), (page, "pendingOnly=trUe"), (page, "pendingOnly=truE"),
            (page, "pendingOnly=TRUEs"), (page, "pendingOnly=TrUe"), (page, "pendingOnly=FalsE"),
            (page, "pendingOnly=falSE"), (page, "pendingOnly=tRUE"), (page, "pendingOnly=FaLSE"),
            (page, "pendingOnly=invalid"), (page, "limit=1.5"), (members, "adminServiceOnly=yes"),
            (Blocked, "pendingOnly=no"), ("/activities/chats/{id}/messages", "limit=2147483648"),
            (header, "knownRevision=fail"), (header, "knownRevision=9223372036854775808"),
            (header, "knownRevision=-9223372036854775809")
        })
        {
            var error = await Assert.ThrowsAsync<BadHttpRequestException>(() => Read(path, param));
            Assert.AreEqual(400, error.StatusCode, param);
        }
        var blank = await Assert.ThrowsAsync<BadHttpRequestException>(() =>
            rooms.Get(app, header, "?userId=b", Owner(), ctx => ctx.Request.RouteValues["id"] = " "));
        Assert.AreEqual(400, blank.StatusCode);
        Assert.AreEqual(0, rooms.Finds);
        foreach (var value in new[] { "", "3", "9223372036854775807", "-9223372036854775808" })
            Assert.AreEqual(value != "3", (await Read(header, "knownRevision=" + value)).GetProperty("changed").GetBoolean());
        foreach (var value in new[] { "1", "true", "T", "t", "True", "TRUE" })
            Assert.AreEqual(0, (await Read(members, "pendingOnly=" + value + "&adminServiceOnly=F")).GetProperty("total").GetInt32());
        foreach (var value in new[] { "0", "false", "F", "f", "False", "FALSE" })
            Assert.AreEqual(1, (await Read(page, "pendingOnly=" + value + "&adminServiceOnly=0")).GetProperty("total").GetInt32());
    }

    [TestMethod]
    public async Task MessageRoutesValidateBeforeReadingAndDistinguishMissingRoomsFromFailedReads()
    {
        await using var app = WebApplication.CreateSlimBuilder().Build();
        app.MapMessages();
        var rooms = new MongoRead.Script("chats");
        async Task Check(int status, string method, string action = "", string body = "{", string query = "?userId=b")
        {
            var path = "/activities/chats/{id}/messages" + (action == "" ? "" : "/{key}/{action}");
            try
            {
                await rooms.Request(app, method, path, query, Owner(), ctx => {
                    ctx.Request.RouteValues["id"] = "room";
                    ctx.Request.RouteValues["key"] = "m";
                    ctx.Request.RouteValues["action"] = action;
                    ctx.Request.Body = new System.IO.MemoryStream(System.Text.Encoding.UTF8.GetBytes(body));
                });
                Assert.Fail("Unexpected message response");
            }
            catch (BadHttpRequestException error) { Assert.AreEqual(status, error.StatusCode); }
        }
        await Check(400, "GET", query: "");
        await Check(404, "POST", "send");
        foreach (var raw in new[] { "", "[]", """{"pinned":"false"}""", """{"pinned":1}""", """{"text":7}""", """{"emoji":false}""" })
            await Check(400, "POST", "pin", raw);
        await Check(400, "POST", "edit", "{}");
        await Check(400, "POST", body: "{}");
        Assert.AreEqual(0, rooms.Finds);
        await Check(403, "POST", body: """{"text":"hello"}""");
        foreach (var raw in new[] { """{"pinned":false}""", """{"pinned":true}""", """{"pinned":null}""", "null" })
            await Check(403, "POST", "pin", raw);
        await Check(403, "POST", "delete");
        await Check(404, "GET");
        rooms.Failure = "find";
        await Check(503, "GET");
    }

    [TestMethod]
    public async Task MessageRoutesReturnTheStoredEditWithoutRepeatingSideEffects()
    {
        await using var app = WebApplication.CreateSlimBuilder().Build();
        app.MapMessages();
        var rooms = new MongoRead.Script("chats") { Rows = [new Doc("id", "room").Add("ownerUserId", "b")] };
        var users = rooms.Related = new MongoRead.Script("users") { Rows = [Owner()] };
        var messages = users.Related = new MongoRead.Script("chatMessages") {
            Rows = [new Doc("id", "m").Add("chatId", "room").Add("senderAvatar", new Doc("id", "b"))
                .Add("clientId", "stored").Add("text", "same")]
        };
        messages.Related = new MongoRead.Script("accessPolicyDefinitions") {
            Rows = [new Doc("permission", "chat.message.edit").Add("resourceType", "chat").Add("grants", new BsonArray())]
        };
        var ctx = await rooms.Request(app, "POST", "/activities/chats/{id}/messages/{key}/{action}", "?userId=b", Owner(), ctx => {
            ctx.Request.RouteValues["id"] = "room";
            ctx.Request.RouteValues["key"] = "m";
            ctx.Request.RouteValues["action"] = "edit";
            ctx.Request.Body = new System.IO.MemoryStream(JsonSerializer.SerializeToUtf8Bytes(new { text = " same " }));
        });
        var result = await JsonSerializer.DeserializeAsync<JsonElement>(ctx.Response.Body);
        Assert.AreEqual("m", result.GetProperty("id").GetString());
        Assert.AreEqual("stored", result.GetProperty("clientId").GetString());
        Assert.AreEqual("same", result.GetProperty("text").GetString());
        Assert.AreEqual(1, messages.Finds);
    }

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
                Event("invalid", "a").Add("expiresAtIso", "not a date"),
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

    internal static async Task<JsonElement> Put(MongoRead.Script rows, WebApplication app, string target, object command)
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
    public async Task BlockArchivesOnlyDirectCopyAndRecountsAlreadyHiddenNotifications()
    {
        await using var app = WebApplication.CreateSlimBuilder().Build();
        app.MapChats();
        var matched = new UpdateResult.Acknowledged(1, 0, null);
        var changes = new System.Collections.Generic.List<string>();
        var inbox = new MongoRead.Script("userNotifications") {
            Total = 4,
            Update = (filter, change) => {
                var recipient = filter["recipientUserId"].AsString;
                changes.Add(recipient);
                Assert.AreEqual(recipient == "owner" ? "a" : "b", filter["senderUserId"].AsString);
                Assert.IsTrue(change["$set"]["hiddenByBlock"].AsBoolean);
                return recipient == "owner" ? matched : new UpdateResult.Acknowledged(0, 0, null);
            }
        };
        var rooms = new MongoRead.Script("chats") {
            Related = inbox, Rows = [new Doc("_id", "mine").Add("ownerUserId", "b").Add("channelType", "contact")],
            Update = (filter, change) => {
                if (filter.Contains("pendingMemberIds"))
                    Assert.AreEqual("b", change["$pull"]["pendingMemberIds"].AsString);
                else
                {
                    Assert.AreEqual("a", filter["ownerUserId"].AsString);
                    Assert.AreEqual("b", change["$pull"]["memberIds"].AsString);
                    Assert.AreEqual("", change["$set"]["title"].AsString);
                }
                return matched;
            },
            FindAndUpdate = (filter, change, _) => {
                changes.Add(filter["_id"].AsString);
                Assert.AreEqual("b", filter["ownerUserId"].AsString);
                Assert.AreEqual(0, change["$set"]["unread"].AsInt32);
                return null;
            }
        };
        var direct = new Doc { { "_id", "direct" }, { "status", "approved" }, { "version", 3 },
            { "leftUserId", "a" }, { "rightUserId", "b" } };
        var access = new MongoRead.Script("chatAccess") {
            Related = rooms, TransactionRows = [
                new Doc(direct.Elements).Set("_id", "existing").Add("groupChatId", "g"), direct,
                new Doc(direct.Elements).Set("_id", "invite").Add("groupChatId", "g").Set("status", "pending").Add("requestedBy", "a")
            ],
            Update = (filter, change) => {
                changes.Add(filter["_id"].AsString);
                Assert.AreEqual("archived", change["$set"]["status"].AsString);
                return matched;
            }
        };
        var users = new MongoRead.Script("users") {
            Related = access, TransactionRows = [Owner().Add("accountUserId", " owner "), new Doc("userId", "a").Add("accountUserId", " other ")],
            FindAndUpdate = (filter, change, _) => {
                Assert.AreEqual("b", filter["userId"].AsString);
                if (change.IsBsonArray) return new Doc("contactRequestsPending", 2);
                Assert.AreEqual("a", change["$addToSet"]["blockedUserIds"].AsString);
                return new Doc("blockedUserIds", new BsonArray { "a" });
            },
            Update = (filter, change) => {
                changes.Add("count");
                Assert.AreEqual("owner", filter["userId"].AsString);
                Assert.AreEqual(4L, change["$set"]["activities.notifications"].ToInt64());
                return matched;
            }
        };
        var result = await Put(users, app, "a", new { action = "block" });
        Assert.AreEqual(2, result.GetProperty("pendingCount").GetInt32());
        Assert.AreEqual(1, result.GetProperty("blockedCount").GetInt32());
        Assert.IsFalse(result.TryGetProperty("chat", out _));
        Assert.AreEqual(1, inbox.Counts);
        CollectionAssert.AreEqual(new[] { "mine", "direct", "invite", "owner", "count", "other" }, changes);
    }

    [TestMethod]
    public async Task BlockPendingDirectInvitationDebitsOnlyTheRecipient()
    {
        await using var app = WebApplication.CreateSlimBuilder().Build();
        app.MapChats();
        var matched = new UpdateResult.Acknowledged(1, 0, null);
        var inbox = new MongoRead.Script("userNotifications") { Update = (_, _) => new UpdateResult.Acknowledged(0, 0, null) };
        var rooms = new MongoRead.Script("chats") {
            Related = inbox, Update = (_, update) => {
                Assert.AreEqual("b", update["$pull"]["memberIds"].AsString);
                return matched;
            }
        };
        var access = new MongoRead.Script("chatAccess") {
            Related = rooms, TransactionRows = [new Doc {
                { "_id", "direct" }, { "status", "pending" }, { "version", 1 },
                { "requestedBy", "a" }, { "leftUserId", "b" }, { "rightUserId", "a" }
            }], Update = (_, _) => matched
        };
        var users = new MongoRead.Script("users") {
            Related = access, TransactionRows = [Owner().Set("blockedUserIds", new BsonArray { "a" })],
            FindAndUpdate = (filter, update, _) => {
                Assert.AreEqual("b", filter["userId"].AsString);
                Assert.IsTrue(update.IsBsonArray);
                return new Doc("contactRequestsPending", 0);
            }
        };
        var result = await Put(users, app, "a", new { action = "block" });
        Assert.AreEqual(0, result.GetProperty("pendingCount").GetInt32());
    }

    [TestMethod]
    public async Task BlockRetriesAndUnblockRespectReverseBlocksAndMissingProfiles()
    {
        await using var app = WebApplication.CreateSlimBuilder().Build();
        app.MapChats();
        var hidden = true;
        var inbox = new MongoRead.Script("userNotifications") {
            Update = (_, change) => {
                Assert.IsTrue(change.Contains(hidden ? "$set" : "$unset"));
                return new UpdateResult.Acknowledged(0, 0, null);
            }
        };
        var access = new MongoRead.Script("chatAccess") { Related = new MongoRead.Script("chats") { Related = inbox } };
        var owner = Owner().Set("blockedUserIds", new BsonArray { " a ", 5, "a", "keep" });
        var users = new MongoRead.Script("users") { Related = access, TransactionRows = [owner] };
        await Put(users, app, "a", new { action = "block" });
        users.TransactionRows.Add(new Doc("userId", "a").Add("blockedUserIds", new BsonArray { " b " }));
        users.FindAndUpdate = (_, change, _) => {
            Assert.AreEqual(new BsonArray { " a ", "a" }, change["$pull"]["blockedUserIds"]["$in"]);
            return new Doc("blockedUserIds", new BsonArray { "keep" });
        };
        var result = await Put(users, app, "a", new { action = "unblock" });
        Assert.AreEqual(1, result.GetProperty("blockedCount").GetInt32());
        hidden = false;
        users.TransactionRows.RemoveAt(1);
        await Put(users, app, "a", new { action = "unblock" });
        users.TransactionRows = [Owner()];
        users.FindAndUpdate = null;
        await Put(users, app, "a", new { action = "unblock" });
        Assert.AreEqual(0, inbox.Counts);
    }

    [TestMethod]
    public async Task BlockFailsBeforeChangingInboxForInvalidPeerOrFailedWrite()
    {
        await using var app = WebApplication.CreateSlimBuilder().Build();
        app.MapChats();
        var access = new MongoRead.Script("chatAccess") { Related = new MongoRead.Script("chats") };
        var users = new MongoRead.Script("users") { Related = access };
        async Task Reject(int status, params Doc[] people)
        {
            users.TransactionRows = people.ToList();
            try { await Put(users, app, "a", new { action = "block" }); Assert.Fail("Unexpected successful block"); }
            catch (BadHttpRequestException error) { Assert.AreEqual(status, error.StatusCode); }
        }
        await Reject(404);
        await Reject(404, Owner());
        await Reject(404, Owner(), new Doc("userId", "a").Add("workspaceGroupId", "foreign"));
        users.FindAndUpdate = (_, _, _) => null;
        await Reject(503, Owner(), new Doc("userId", "a"));
        users.FindAndUpdate = (_, _, _) => throw new MongoException("write");
        await Reject(503, Owner(), new Doc("userId", "a"));
    }

    [TestMethod]
    public async Task InvalidCommandsAndSelfTargetsFailBeforeStorage()
    {
        await using var app = WebApplication.CreateSlimBuilder().Build();
        app.MapChats();
        var rows = new MongoRead.Script("chatAccess");
        foreach (var (target, command, status) in new (string, object, int)[] {
            (null, new {}, 404), (" ", new {}, 404), ("b", new {}, 404), ("a", new { action = 1 }, 400),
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

    [TestMethod]
    public async Task RechecksBothProfilesOnOpenRoomsAndHeaderSync()
    {
        await using var app = WebApplication.CreateSlimBuilder().Build();
        app.MapChats();
        var a = new Doc("userId", "a").Add("name", "Alice");
        var b = new Doc("userId", "b");
        var room = new Doc("id", "room").Add("ownerUserId", "b").Add("channelType", "contact")
            .Add("memberIds", new BsonArray { "a", "b" }).Add("unread", 7);
        var users = new MongoRead.Script("users") { Rows = [a, b] };
        var rooms = new MongoRead.Script("chats") { Rows = [room], Related = users };
        const string view = "/activities/chats/by-id/{id}";
        const string header = "/activities/chats/{id}/header-sync";
        async Task<JsonElement> Read(string path)
        {
            var ctx = await rooms.Get(app, path, "?userId=b", Owner(), req => req.Request.RouteValues["id"] = "room");
            return await JsonSerializer.DeserializeAsync<JsonElement>(ctx.Response.Body);
        }
        async Task Denied(string path, int status)
        {
            try { await Read(path); Assert.Fail("Unexpected room access"); }
            catch (BadHttpRequestException error) { Assert.AreEqual(status, error.StatusCode); }
        }
        var result = await Read(view);
        Assert.AreEqual(7, result.GetProperty("unread").GetInt32());
        Assert.AreEqual("Alice", result.GetProperty("members")[0].GetProperty("name").GetString());
        Assert.AreEqual(1, users.Finds);
        room["lastSenderId"] = "a";
        Assert.AreEqual("a", (await Read(header)).GetProperty("lastSenderId").GetString());
        Assert.AreEqual(2, users.Finds);
        room.Remove("lastSenderId");
        foreach (var (person, target) in new[] { (a, "b"), (b, "a") })
        {
            person["blockedUserIds"] = new BsonArray { " " + target + " " };
            await Denied(view, 404);
            await Denied(header, 404);
            person.Remove("blockedUserIds");
        }
        users.Rows.Clear();
        Assert.AreEqual(0, (await Read(view)).GetProperty("members").GetArrayLength());
        users.Failure = "find";
        await Denied(header, 503);
        foreach (var copy in new[] {
            new Doc(room.Elements).Add("contactGroup", true),
            new Doc(room.Elements).Set("memberIds", new BsonArray { "b" }),
            new Doc(room.Elements).Set("channelType", "event")
        })
        {
            rooms.Rows = [copy];
            Assert.AreEqual(7, (await Read(header)).GetProperty("unread").GetInt32());
        }
        users.Failure = null;
        Assert.AreEqual(7, (await Read(view)).GetProperty("unread").GetInt32());
    }

    [TestMethod]
    public async Task ContactHeadersAndMessageGrantsUseAccountButEventsKeepProfile()
    {
        await using var app = WebApplication.CreateSlimBuilder().Build();
        app.MapChats();
        app.MapMessages();
        var profile = new Doc("userId", "child").Add("accountUserId", " b ");
        var room = new Doc("id", "room").Add("ownerUserId", "b").Add("channelType", "contact").Add("unread", 7);
        var policies = new MongoRead.Script("accessPolicyDefinitions") {
            Related = new MongoRead.Script("chatMessages"),
            Rows = [new Doc("permission", "chat.message.delete").Add("resourceType", "chat").Add("grants", new BsonArray())]
        };
        var users = new MongoRead.Script("users") { Related = policies };
        var rooms = new MongoRead.Script("chats") { Rows = [room], Related = users };
        async Task<int> Header()
        {
            var ctx = await rooms.Get(app, "/activities/chats/{id}/header-sync", "?userId=child", profile,
                req => req.Request.RouteValues["id"] = "room");
            return (await JsonSerializer.DeserializeAsync<JsonElement>(ctx.Response.Body)).GetProperty("unread").GetInt32();
        }
        foreach (var status in new[] { 401, 503 })
        {
            try { await Header(); Assert.Fail("Unexpected room access"); }
            catch (BadHttpRequestException e) { Assert.AreEqual(status, e.StatusCode); }
            Assert.AreEqual(new Doc("ownerUserId", "b").Add("id", "room").Add("channelType", "contact"), rooms.Filter);
            Assert.AreEqual(new Doc("userId", "b"), users.Filter);
            users.Failure = "find";
        }
        users.Failure = null;
        users.Rows = [Owner()];
        Assert.AreEqual(7, await Header());
        foreach (var (subject, status) in new[] { ("child", 404), ("b", 404), ("other", 403) })
        {
            try
            {
                await rooms.Request(app, "POST", "/activities/chats/{id}/messages/{key}/{action}", "?userId=" + subject, profile, ctx => {
                    ctx.Request.RouteValues["id"] = "room";
                    ctx.Request.RouteValues["key"] = "missing";
                    ctx.Request.RouteValues["action"] = "delete";
                });
                Assert.Fail("Unexpected write");
            }
            catch (BadHttpRequestException e) { Assert.AreEqual(status, e.StatusCode); }
            Assert.AreEqual("b", policies.Pipeline[2]["$lookup"]["pipeline"][0]["$match"]["subjectUserId"].AsString);
        }
        rooms.Rows = [new Doc("ownerUserId", "child").Add("channelType", "event").Add("unread", 3)];
        rooms.SelectRows = filter => filter.Contains("channelType") ? [] : rooms.Rows;
        Assert.AreEqual(3, await Header());
        Assert.AreEqual("child", profile["userId"].AsString);
    }

    [TestMethod]
    public async Task RoomSelectionRespectsOwnerSupportWorkspaceAndHistory()
    {
        var other = new Doc("ownerUserId", "a").Add("memberIds", new BsonArray { "b" });
        var mine = new Doc("ownerUserId", "b");
        var rooms = new MongoRead.Script("chats") { Rows = [other, mine] };
        var db = rooms.Database();
        async Task Denied(Doc user, string id = "room", bool history = false, int status = 404)
        {
            try { await Chats.Require(db, user, id, history); Assert.Fail("Unexpected room access"); }
            catch (BadHttpRequestException error) { Assert.AreEqual(status, error.StatusCode); }
        }
        Assert.AreSame(mine, (await Chats.Require(db, Owner(), " room ")).viewer);
        Assert.AreEqual("room", rooms.Filter["id"].AsString);
        rooms.Rows = [other];
        Assert.AreSame(other, (await Chats.Require(db, Owner(), "room")).viewer);
        var admin = Owner().Add("admin", true);
        var support = new Doc("ownerUserId", "a").Add("channelType", "supportCase");
        rooms.Rows = [support];
        await Denied(Owner());
        await Denied(Owner().Add("admin", true).Add("workspaceGroupId", "other"));
        Assert.AreSame(support, (await Chats.Require(db, admin, "room")).viewer);
        support["channelType"] = "appSupport";
        Assert.AreSame(support, (await Chats.Require(db, admin, "room")).viewer);
        await Denied(Owner().Add("hostTier", "admin"));
        support["channelType"] = "event";
        await Denied(admin);
        foreach (var shape in new[] {
            new Doc("channelType", " SupportCASE "), new Doc("supportCase", new Doc()), new Doc("id", "c-support-admin-42")
        })
        {
            shape.Add("ownerUserId", "a").Add("memberIds", new BsonArray { " b " }).Add("supportBaseGroupId", "g");
            rooms.Rows = [shape];
            Assert.AreSame(shape, (await Chats.Require(db, Owner(), "room")).viewer);
            await Denied(Owner().Add("admin", true).Add("workspaceGroupId", "other"));
            await Denied(Owner().Add("hostTier", "Admin").Add("workspaceGroupId", "other"));
            var local = new Doc("userId", "admin-demo-ava").Add("workspaceGroupId", "g");
            Assert.AreSame(shape, (await Chats.Require(db, local, "room")).viewer);
            local.Set("userId", "ops").Add("statusText", "Admin workspace");
            Assert.AreSame(shape, (await Chats.Require(db, local, "room")).viewer);
        }
        await Denied(Owner(), " ");
        await Denied(new Doc(), status: 401);
        rooms.Rows.Clear();
        await Denied(Owner(), history: true);
        rooms.SelectRows = filter => filter["archivedAtIso"].IsBsonNull ? [] : [mine];
        mine.Add("memberIds", new BsonArray { "a", "b" });
        foreach (var stamp in new[] { "bad", "2026-01-03", "2026-01-03T08:00:00", "2026-02-31T08:00:00Z" })
        {
            mine["archivedAtIso"] = stamp;
            await Denied(Owner(), history: true);
        }
        mine["archivedAtIso"] = "2026-01-03T08:00:00Z";
        await Denied(Owner());
        var archived = await Chats.Require(db, Owner(), "room", true);
        Assert.AreEqual(mine["archivedAtIso"], archived.viewer["archivedAtIso"]);
        Assert.AreEqual(0, archived.viewer["memberIds"].AsBsonArray.Count);
        Assert.AreEqual(2, mine["memberIds"].AsBsonArray.Count);
        Assert.AreEqual(0, archived.copies.Count);
        mine["ownerUserId"] = "a";
        await Denied(Owner(), history: true);
    }

    static async Task<JsonElement> OpenContact(MongoRead.Script db, WebApplication app, Doc owner, string target)
    {
        var ctx = await db.Request(app, "POST", "/activities/chats/contact", actor: owner, prepare: request => {
            request.Request.Body = new System.IO.MemoryStream(JsonSerializer.SerializeToUtf8Bytes(new { targetUserId = target }));
        });
        return await JsonSerializer.DeserializeAsync<JsonElement>(ctx.Response.Body);
    }

    [TestMethod]
    public async Task ReopenUsesCurrentContactRoomAndNeverOverwritesMessagesOrCounters()
    {
        await using var app = WebApplication.CreateSlimBuilder().Build();
        app.MapChats();
        var owner = new Doc("userId", "child").Add("accountUserId", "b");
        var a = new Doc("userId", "a").Add("name", "🌍anna Test");
        var b = new Doc("userId", "b").Add("name", "🌍b");
        var room = new Doc("id", "room").Add("ownerUserId", "b").Add("memberIds", new BsonArray { "a", "b" })
            .Add("channelType", "contact").Add("unread", 1);
        var other = new Doc(room.Elements).Set("ownerUserId", "a");
        var latest = new Doc(room.Elements).Set("unread", 7);
        var writes = new System.Collections.Generic.List<Doc>();
        var rooms = new MongoRead.Script("chats") {
            SelectRows = filter => filter.Contains("id") ? [latest] : [room, other],
            Update = (_, update) => {
                Assert.AreEqual(1, update.ElementCount);
                writes.Add(update["$setOnInsert"].AsBsonDocument);
                return new UpdateResult.Acknowledged(1, 0, null);
            }
        };
        var users = new MongoRead.Script("users") { Rows = [a, b], Related = rooms };
        var access = new MongoRead.Script("chatAccess") { Rows = [new Doc("version", 3)], Related = users };
        var first = await OpenContact(access, app, owner, " a ");
        Assert.AreEqual(7, first.GetProperty("unread").GetInt32());
        Assert.AreEqual(new Doc("_id", "1:ab").Add("status", "approved"), access.Filter);
        Assert.AreEqual(0, writes.Count);
        other["id"] = "other";
        latest["id"] = "c-contact-YQpi.3";
        latest["lastMessage"] = "latest";
        var reopened = await OpenContact(access, app, owner, "a");
        Assert.AreEqual("latest", reopened.GetProperty("lastMessage").GetString());
        Assert.AreEqual(latest["id"], rooms.Filter["id"]);
        Assert.AreEqual(2, writes.Count);
        Assert.AreEqual("a", writes[0]["ownerUserId"].AsString);
        Assert.AreEqual("b", writes[1]["ownerUserId"].AsString);
        Assert.AreEqual("🌍B", writes[0]["avatar"].AsString);
        Assert.AreEqual("🌍T", writes[1]["avatar"].AsString);
        Assert.IsTrue(writes.All(w => w["id"] == latest["id"] && w["memberIds"] == room["memberIds"]));
        access.Rows = [new Doc()];
        latest["id"] = "c-contact-YQpi";
        var legacy = await OpenContact(access, app, owner, "a");
        Assert.AreEqual("c-contact-YQpi", legacy.GetProperty("id").GetString());
        Assert.AreEqual(latest["id"], rooms.Filter["id"]);
        int calls = 0;
        users.SelectRows = _ => ++calls == 1 ? [a, b] : [new Doc(a.Elements).Add("blockedUserIds", new BsonArray { "b" }), b];
        try { await OpenContact(access, app, owner, "a"); Assert.Fail("Unexpected room after block"); }
        catch (BadHttpRequestException error) { Assert.AreEqual(404, error.StatusCode); }
    }

    [TestMethod]
    public async Task ContactRequiresAnApprovedVisibleTargetAndSuccessfulStorage()
    {
        await using var app = WebApplication.CreateSlimBuilder().Build();
        app.MapChats();
        var rooms = new MongoRead.Script("chats");
        var users = new MongoRead.Script("users") { Related = rooms };
        var access = new MongoRead.Script("chatAccess") { Related = users };
        async Task Denied(int status, string target = "a", string actor = "b")
        {
            try { await OpenContact(access, app, new Doc("userId", actor), target); Assert.Fail("Unexpected room"); }
            catch (BadHttpRequestException error) { Assert.AreEqual(status, error.StatusCode); }
        }
        await Denied(401, actor: "");
        await Denied(400, "b");
        await Denied(400, "");
        await Denied(403);
        access.Rows = [new Doc("status", "approved")];
        await Denied(404);
        var a = new Doc("userId", "a").Add("initials", "A");
        var b = new Doc("userId", "b");
        users.Rows = [a, b];
        foreach (var u in users.Rows)
        {
            u.Add("deletedAtIso", "old");
            await Denied(404);
            u.Remove("deletedAtIso");
        }
        foreach (var collection in new[] { access, users, rooms })
        {
            collection.Failure = "find";
            await Denied(503);
            collection.Failure = null;
        }
        foreach (int step in new[] { 1, 2 })
        {
            int writes = 0;
            rooms.Update = (_, change) => {
                Assert.AreEqual("c-contact-YQpi", change["$setOnInsert"]["id"].AsString);
                if (++writes == step) throw new MongoException("write");
                return new UpdateResult.Acknowledged(1, 0, null);
            };
            await Denied(503);
            Assert.AreEqual(step, writes);
        }
    }
}
