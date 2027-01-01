using System.Collections.Generic;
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
public sealed class ChatLeaveTest
{
    [TestMethod]
    public async Task ArchiveLinksOnlyMatchingLegacyPreviewsAtDeparture()
    {
        var users = new MongoRead.Script("users") { Rows = [Owner()] };
        var messages = new MongoRead.Script("chatMessages") { Related = users };
        var legacy = Room().Set("memberIds", new BsonArray { "me" }).Add("lastMessage", "Sent an image");
        Doc fields = null;
        var rooms = new MongoRead.Script("chats") {
            Rows = [legacy], Related = messages, Update = (_, _) => Saved(0),
            FindAndUpdate = (_, update, _) => { fields = update["$set"].AsBsonDocument; return null; }
        };
        var item = new Doc("id", "m").Add("sentAtIso", "then").Add("attachments", new BsonArray { new Doc("type", "image") });
        foreach (var latest in new[] { item, null, new Doc("text", "other") })
        {
            messages.Rows = latest == null ? [] : [latest];
            await Leave(rooms);
            Assert.AreEqual(latest == item ? "m" : "", fields.Text("lastMessageId"));
            Assert.AreEqual(new Doc("chatId", "room").Add("sentAtIso", new Doc("$lte", fields["archivedAtIso"])), messages.Filter);
            Assert.AreEqual(new Doc("sentAtIso", -1).Add("id", -1), messages.Options.Sort.Render(messages.Render));
        }
        messages.Failure = "find";
        await Rejects(rooms, 503);
        legacy["lastMessageId"] = "known";
        await Leave(rooms);
        Assert.AreEqual(4, messages.Finds);
    }

    static Doc Room() => new()
    {
        { "_id", "mine" }, { "id", "room" }, { "ownerUserId", "me" },
        { "memberIds", new BsonArray { "me", "peer" } }, { "channelType", "contact" }
    };

    static Doc Approved() => new() { { "_id", "current" }, { "groupChatId", "room" }, { "status", "approved" }, { "version", 1 } };
    static Doc Owner() => new("activities", new Doc("chats", 3).Add("chat", new Doc("contacts", 2)));
    static UpdateResult Saved(long count = 1) => new UpdateResult.Acknowledged(count, count, null);

    static async Task<JsonElement> Leave(MongoRead.Script rooms, Doc actor = null)
    {
        await using var app = WebApplication.CreateSlimBuilder().Build();
        app.MapChats();
        var ctx = await rooms.Request(app, "POST", "/activities/chats/{id}/leave",
            actor: actor ?? new Doc("userId", "profile").Add("accountUserId", " me "),
            prepare: request => request.Request.RouteValues["id"] = "room");
        return await JsonSerializer.DeserializeAsync<JsonElement>(ctx.Response.Body);
    }

    static async Task Rejects(MongoRead.Script rooms, int status, Doc actor = null)
    {
        try { await Leave(rooms, actor); Assert.Fail("Unexpected successful departure"); }
        catch (BadHttpRequestException error) { Assert.AreEqual(status, error.StatusCode); }
    }

    [TestMethod]
    public async Task OnlyRelatedPermissionsAndAccountCopyChange()
    {
        var calls = new List<string>();
        var users = new MongoRead.Script("users") {
            Rows = [Owner()], Update = (key, update) => {
                calls.Add("counters");
                Assert.AreEqual("me", key["userId"].AsString);
                Assert.AreEqual(new Doc { { "activities.chats", -2 }, { "activities.chat.all", -2 },
                    { "activities.chat.contacts", -2 } }, update["$inc"].AsBsonDocument);
                return Saved();
            }
        };
        var access = new MongoRead.Script("chatAccess") {
            Related = users,
            Rows = [
                new Doc { { "leftUserId", "me" }, { "rightUserId", "peer" }, { "status", "approved" } },
                Approved().Set("_id", "incoming").Set("status", "pending").Add("requestedBy", "other"), Approved()
            ],
            Update = (key, update) => {
                calls.Add("access");
                Assert.AreEqual("current", key["_id"].AsString);
                Assert.AreEqual(1, key["version"].AsInt32);
                Assert.AreEqual("archived", update["$set"]["status"].AsString);
                Assert.AreEqual(2L, update["$set"]["version"].ToInt64());
                return Saved();
            }
        };
        var rooms = new MongoRead.Script("chats") {
            Related = access, Rows = [Room().Add("contactGroup", true).Add("pendingMemberIds", new BsonArray { "other" })],
            Update = (key, update) => {
                calls.Add("members");
                Assert.AreEqual("me", key["ownerUserId"]["$ne"].AsString);
                Assert.AreEqual("me", update["$pull"]["memberIds"].AsString);
                return Saved();
            },
            FindAndUpdate = (key, update, _) => {
                calls.Add("archive");
                Assert.AreEqual("mine", key["_id"].AsString);
                Assert.AreEqual(0, update["$set"]["unread"].AsInt32);
                return new Doc("unread", 2);
            }
        };
        var result = await Leave(rooms);
        Assert.AreEqual(3, result.GetProperty("chats").GetInt32());
        Assert.AreEqual(2, result.GetProperty("chatCounters").GetProperty("contacts").GetInt32());
        Assert.AreEqual("me", rooms.Filter["ownerUserId"].AsString);
        Assert.AreEqual("me", rooms.Filter["memberIds"].AsString);
        Assert.AreEqual("contact", rooms.Filter["channelType"].AsString);
        Assert.AreEqual(new BsonArray { "2:mepeer", "room:2:mepeer", "2:meother", "room:2:meother" }, access.Filter["_id"]["$in"]);
        CollectionAssert.AreEqual(new[] { "access", "members", "archive", "counters" }, calls);
    }

    [TestMethod]
    public async Task RetryLastMemberAndUnavailableCounters()
    {
        var users = new MongoRead.Script("users") { Rows = [Owner()] };
        var rooms = new MongoRead.Script("chats") { Rows = [Room().Add("archivedAtIso", "2026-03-09")], Related = users };
        Assert.AreEqual(3, (await Leave(rooms, new Doc("userId", "me"))).GetProperty("chats").GetInt32());
        users.Rows.Clear();
        await Rejects(rooms, 503);
        users.Failure = "find";
        await Rejects(rooms, 503);
        users.Failure = null;
        users.Rows.Add(Owner());
        rooms.Rows = [Room().Set("memberIds", new BsonArray { "me" })];
        rooms.Update = (_, _) => Saved(0);
        rooms.FindAndUpdate = (_, _, _) => null;
        Assert.AreEqual(3, (await Leave(rooms)).GetProperty("chats").GetInt32());
    }

    [TestMethod]
    public async Task MissingActorsAndConflictsStopBeforeCounters()
    {
        var rooms = new MongoRead.Script("chats");
        foreach (var id in new[] { "", "anonymousUser" }) await Rejects(rooms, 401, new Doc("userId", id));
        Assert.AreEqual(0, rooms.Finds);
        await Rejects(rooms, 404);
        rooms.Failure = "find";
        await Rejects(rooms, 503);
        rooms.Failure = null;
        rooms.Rows = [Room()];
        var access = rooms.Related = new MongoRead.Script("chatAccess") { Rows = [Approved()], Failure = "find" };
        await Rejects(rooms, 503);
        access.Failure = null;
        access.Update = (_, _) => throw new MongoException("write");
        await Rejects(rooms, 503);
        access.Update = (_, _) => Saved(0);
        await Rejects(rooms, 409);
        access.Rows[0].Set("version", long.MaxValue);
        await Rejects(rooms, 409);
    }

    [TestMethod]
    public async Task OutgoingGroupRequestWithoutVersionDecrementsRecipient()
    {
        var calls = new List<string>();
        var users = new MongoRead.Script("users") {
            Rows = [Owner()], FindAndUpdate = (filter, update, options) => {
                calls.Add("pending");
                Assert.AreEqual("peer", filter["userId"].AsString);
                Assert.AreEqual(-1, update[0]["$set"]["contactRequestsPending"]["$max"][1]["$add"][1].AsInt32);
                Assert.AreEqual(ReturnDocument.After, options.ReturnDocument);
                return new Doc("contactRequestsPending", 0);
            }
        };
        var access = new MongoRead.Script("chatAccess") {
            Related = users,
            Rows = [Approved().Set("version", BsonNull.Value).Set("status", "pending")
                .Add("requestedBy", "me").Add("leftUserId", "me").Add("rightUserId", "peer")],
            Update = (_, update) => {
                Assert.AreEqual(0L, update["$set"]["version"].ToInt64());
                return Saved();
            }
        };
        var rooms = new MongoRead.Script("chats") {
            Related = access, Rows = [Room()], FindAndUpdate = (_, _, _) => new Doc("unread", 0),
            Update = (_, update) => {
                calls.Add(update["$pull"].AsBsonDocument.GetElement(0).Name);
                return Saved();
            }
        };
        await Leave(rooms);
        CollectionAssert.AreEqual(new[] { "pendingMemberIds", "pending", "memberIds" }, calls);
    }
}
