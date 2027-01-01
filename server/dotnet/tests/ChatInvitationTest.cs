using System;
using System.Reflection;
using MongoDB.Driver.Core.Clusters;
using MongoDB.Driver.Core.Connections;
using MongoDB.Driver.Core.Servers;
using System.Collections.Generic;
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
public sealed class ChatInvitationTest
{
    readonly Doc a = new Doc("userId", "a").Add("name", "Alice");
    readonly Doc b = new Doc("userId", "b").Add("name", "Bob");
    readonly Doc c = new Doc("userId", "c");
    readonly Doc pending = new Doc("status", "pending").Add("requestedBy", "a")
        .Add("requestedAtIso", "2026-01-03T08:00:00Z").Add("version", 1L);
    readonly MongoRead.Script access = new("chatAccess");
    readonly MongoRead.Script users = new("users");
    readonly MongoRead.Script rooms = new("chats");
    readonly List<(Doc filter, Doc change)> writes = [];
    readonly List<Doc> notifications = [];
    Doc room = new Doc("memberIds", new BsonArray { "a", "b" }).Add("lastMessage", "Third").Add("lastSubjectUserId", "c");
    Doc opening, saved, counter;
    long existing = 1;

    public ChatInvitationTest()
    {
        access.TransactionRows = [pending];
        access.Insert = row => saved = row;
        access.Replace = (filter, row) => {
            Assert.AreEqual(pending["version"], filter["version"]);
            saved = row;
            return new ReplaceOneResult.Acknowledged(1, 1, null);
        };
        access.Related = users;
        users.SelectRows = filter => filter["userId"]["$in"].AsBsonArray.Count == 2 ? [a, b] : [a, b, c];
        users.FindAndUpdate = (key, update, options) => {
            counter = key;
            return new Doc("contactRequestsPending", 3);
        };
        users.Update = (key, change) => {
            Assert.AreEqual(new Doc("$inc", new Doc("activities.notifications", 1)), change);
            return new UpdateResult.Acknowledged(1, 1, null);
        };
        users.Related = rooms;
        rooms.FindAndUpdate = (_, _, _) => room;
        rooms.Update = (key, change) => {
            writes.Add((key.DeepClone().AsBsonDocument, change));
            return new UpdateResult.Acknowledged(existing, 0, null);
        };
        var messages = rooms.Related = new MongoRead.Script("chatMessages");
        messages.Update = (_, change) => {
            opening = change["$setOnInsert"].AsBsonDocument;
            return new UpdateResult.Acknowledged(0, 0, null);
        };
        var settings = messages.Related = new MongoRead.Script("deploymentConfigurations");
        var outbox = settings.Related = new MongoRead.Script("notificationOutbox") { Insert = notifications.Add };
        outbox.Related = new MongoRead.Script("userNotifications") {
            Bulk = batch => Assert.IsTrue(((UpdateOneModel<Doc>)batch.Single()).IsUpsert)
        };
    }

    async Task<JsonElement> Put(object command)
    {
        await using var app = WebApplication.CreateSlimBuilder().Build();
        app.MapChats();
        return await ChatSnapshotTest.Put(access, app, "a", command);
    }

    async Task Reject(int status, object command)
    {
        try { await Put(command); Assert.Fail("Unexpected successful invitation"); }
        catch (BadHttpRequestException error) { Assert.AreEqual(status, error.StatusCode); }
        Assert.AreEqual(0, notifications.Count);
    }

    [TestMethod]
    public async Task MergesActiveCopiesAndRestoresOnlyArchivedRooms()
    {
        pending.Add("groupChatId", "g");
        rooms.Rows = [new Doc("memberIds", new BsonArray { "a", "c" }),
            new Doc("memberIds", new BsonArray { " d ", "c", "" }), new Doc()];
        var ids = new BsonArray { "a", "b", "c", "d" };
        foreach (var old in new[] { true, false })
        {
            writes.Clear();
            existing = old ? 1 : 0;
            room = new Doc("memberIds", new BsonArray { "a", "b" }).Add("contactGroup", old).Add("createdBy", "c");
            if (old) room.Add("groupCreatedBy", "c").Add("pendingMemberIds", new BsonArray { "e" });
            var result = await Put(new { action = "approve", groupChatId = "g", version = 1 });
            Assert.AreEqual(3, result.GetProperty("pendingCount").GetInt32());
            Assert.AreEqual(new Doc("userId", "b"), counter);
            Assert.AreEqual(2L, saved["version"].AsInt64);
            Assert.AreEqual("contact-chat-approved", notifications.Last()["notificationType"].AsString);
            Assert.AreEqual(new BsonArray { "a" }, notifications.Last()["recipientUserIds"]);
            Assert.AreEqual(new Doc("id", "g").Add("archivedAtIso", BsonNull.Value), rooms.Filter);
            Assert.AreEqual(ids, users.Filter["userId"]["$in"]);
            var fields = writes[old ? 0 : 1].change["$setOnInsert"];
            Assert.AreEqual(ids, fields["memberIds"]);
            Assert.AreEqual(old ? "c" : "a", fields["groupCreatedBy"].AsString);
            Assert.AreEqual(old ? new BsonArray { "e" } : new BsonArray(), fields["pendingMemberIds"]);
            if (old)
            {
                Assert.AreEqual(BsonNull.Value, writes[1].filter["archivedAtIso"]["$ne"]);
                Assert.IsFalse(writes[1].change["$set"].AsBsonDocument.Contains("unread"));
                Assert.IsTrue(writes[1].change["$unset"].AsBsonDocument.Contains("archivedAtIso"));
            }
            else Assert.AreEqual(true, writes[0].filter["contactGroup"]["$ne"].AsBoolean);
            Assert.AreEqual(ids, writes[2].filter["memberIds"]["$not"]["$all"]);
            Assert.AreEqual(ids, writes[2].change["$addToSet"]["memberIds"]["$each"]);
            Assert.AreEqual("b", writes[3].change["$pull"]["pendingMemberIds"].AsString);
        }
    }

    [TestMethod]
    public async Task DirectMessagesAndDecisionsUseTheSameRoom()
    {
        access.TransactionRows = [];
        await Put(new { action = "request", message = " Hello " });
        var fields = writes.Single().change["$setOnInsert"];
        Assert.AreEqual("Alice", fields["title"].AsString);
        Assert.AreEqual("Hello", opening["text"].AsString);
        Assert.AreEqual(fields["lastMessageId"], opening["id"]);
        Assert.AreEqual(new Doc("userId", "a"), counter);
        Assert.AreEqual("contact-chat-requested", notifications.Single()["notificationType"].AsString);
        access.TransactionRows = [pending.Set("version", 0L)];
        await Put(new { action = "approve", version = 0 });
        var copy = writes[1].change["$setOnInsert"];
        Assert.AreEqual(fields["id"], copy["id"]);
        Assert.AreEqual("Third", copy["lastMessage"].AsString);
        Assert.AreEqual("c", copy["lastSubjectUserId"].AsString);
        await Put(new { action = "reject", version = 0 });
        Assert.AreEqual("b", writes[2].change["$pull"]["pendingMemberIds"].AsString);
    }

    [TestMethod]
    public async Task RejectsMissingRoomOrBlockedMemberInEitherDirection()
    {
        var approve = new { action = "approve", version = 1 };
        room = null;
        await Reject(409, approve);
        room = new Doc("memberIds", new BsonArray { "a", "b", "c" });
        c.Add("blockedUserIds", new BsonArray { "b" });
        await Reject(409, approve);
        c.Remove("blockedUserIds");
        b.Add("blockedUserIds", new BsonArray { "c" });
        pending.Add("groupChatId", "g");
        await Reject(409, new { action = "approve", version = 1, groupChatId = "g" });
        Assert.AreEqual(0, writes.Count);
    }

    [TestMethod]
    public async Task ExtraDirectMembersDoNotConvertTheRoomAndMissingNamesUseIds()
    {
        room["memberIds"] = new BsonArray { "a", "b", "c" };
        await Put(new { action = "approve", version = 1 });
        Assert.IsFalse(writes.Single().change["$setOnInsert"]["contactGroup"].AsBoolean);
        access.TransactionRows = [];
        b.Remove("name");
        await Put(new { action = "request", message = "Hello" });
        Assert.AreEqual("b", opening["sender"].AsString);
    }

    [TestMethod]
    public async Task RejectsMissingOrUnavailableProfiles()
    {
        users.SelectRows = _ => [b];
        await Reject(404, new { action = "request" });
        users.SelectRows = _ => [a, b];
        a.Add("blockedUserIds", new BsonArray { "b" });
        await Reject(404, new { action = "request" });
        Assert.AreEqual(0, access.Finds);
    }

    [TestMethod]
    public async Task RejectsMissingOverflowAndRacingVersions()
    {
        pending["status"] = "archived";
        foreach (var version in new BsonValue[] { BsonNull.Value, long.MaxValue })
        {
            pending["version"] = version;
            await Reject(409, new { action = "request" });
        }
        pending["version"] = 1;
        access.Replace = (_, _) => new ReplaceOneResult.Acknowledged(0, 0, null);
        await Reject(409, new { action = "request" });
        Assert.AreEqual(0, writes.Count);
    }

    [TestMethod]
    public async Task MissingCounterAbortsChange()
    {
        users.FindAndUpdate = (_, _, _) => null;
        try { await Put(new { action = "reject", version = 1 }); Assert.Fail("Missing counter"); }
        catch (BadHttpRequestException error) { Assert.AreEqual(503, error.StatusCode); }
    }

    [TestMethod]
    public async Task DuplicateKeyConflictsAndOtherDriverFailures()
    {
        var connection = new ConnectionId(new ServerId(new ClusterId(), new System.Net.DnsEndPoint("mock", 27017)));
        access.TransactionRows = [];
        foreach (var code in new[] { 11000, 121 })
        {
            // The driver only exposes an internal constructor for a server write error.
            var category = code == 11000 ? ServerErrorCategory.DuplicateKey : ServerErrorCategory.Uncategorized;
            var write = (WriteError)Activator.CreateInstance(typeof(WriteError), BindingFlags.Instance | BindingFlags.NonPublic,
                null, new object[] { category, code, "write", new Doc() }, null);
            access.Insert = _ => throw new MongoWriteException(connection, write, null, null);
            await Reject(code == 11000 ? 409 : 503, new { action = "request" });
        }
    }
}
