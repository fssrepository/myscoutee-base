using System.Text.Json;
using System.Linq;
using System.Collections.Generic;
using Microsoft.AspNetCore.Http;
using Microsoft.Extensions.DependencyInjection;
using StackExchange.Redis;
using System.Threading.Tasks;
using Microsoft.VisualStudio.TestTools.UnitTesting;
using MongoDB.Bson;
using UpdateModel = MongoDB.Driver.UpdateOneModel<MongoDB.Bson.BsonDocument>;
using Doc = MongoDB.Bson.BsonDocument;

namespace MyScoutee.Tests;

[TestClass]
public sealed class ChatStreamTest
{
    [TestMethod]
    public void EditsPreserveOriginalSpacingAndDoNotMutatePriorHistoryBeforeStorage()
    {
        var msg = new Doc("senderAvatar", new Doc("id", "a")).Add("previousText", new BsonArray { new Doc("text", "first") })
            .Add("text", " old ").Add("editedAtIso", "at");
        Doc Change(string action) => Messages.MessageChange(msg, action, new Doc("text", " new "), new BsonArray(),
            ("a", "Alex", "A", "man"), "now");
        Assert.AreEqual(new Doc("text", " old ").Add("editedAtIso", "at"), Change("edit")["previousText"][1]);
        Assert.AreEqual(1, msg.List("previousText").Count);
        msg["text"] = BsonNull.Value;
        Assert.AreEqual("", Change("edit")["previousText"][1]["text"].AsString);
        Assert.AreEqual(404, Assert.Throws<BadHttpRequestException>(() => Change("send")).StatusCode);
    }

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
        message["reactions"] = new BsonArray {
            new Doc("userGender", "system").Add("emoji", "x"),
            new Doc("userId", "b").Add("userGender", "deleted").Add("emoji", "y")
        };
        var (legacy, _) = await Messages.MessageDelivery(db, message, users.Rows[2], copies);
        var reactions = JsonSerializer.SerializeToElement(legacy["reactions"]);
        Assert.AreEqual("system", reactions[0].GetProperty("userGender").GetString());
        Assert.AreEqual("deleted", reactions[1].GetProperty("userGender").GetString());
    }

    [TestMethod]
    public async Task PublishingDoesNotSwallowUnexpectedFailures()
    {
        var failure = new System.InvalidOperationException("unexpected");
        var redis = MongoRead.Mock<IDatabase>((_, _) => Task.FromException<RedisResult>(failure));
        using var services = RedisFixture.Services(redis);
        var ctx = new DefaultHttpContext { RequestServices = services };
        var caught = await Assert.ThrowsAsync<System.InvalidOperationException>(
            () => Messages.Publish(ctx, new Dictionary<string, object> { ["type"] = "typing" }));
        Assert.AreSame(failure, caught);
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

    internal static ServiceProvider RecordingRedis(List<object[]> writes, bool failFirst = false, List<string[]> presence = null, ChatCallTest.RoomStore calls = null,
        System.Func<StreamPosition[], RedisStream[]> read = null)
    {
        var sockets = new HashSet<string>();
        if (presence == null) sockets.Add("p:" + System.Guid.NewGuid());
        var redis = MongoRead.Mock<IDatabase>((method, args) =>
        {
            if (method.Name == "StreamReadAsync") return Task.FromResult(read((StreamPosition[])args[0]));
            if (method.Name == "ExecuteAsync" && args[0].ToString() == "TIME")
                return Task.FromResult(RedisResult.Create(new RedisValue[] { "1000", "0" }));
            if (calls != null && method.Name == "StringGetAsync") return calls.Get(args[0].ToString());
            if (calls != null && method.Name == "CreateTransaction") return calls.Transaction();
            if (method.Name == "SortedSetRemoveAsync")
            {
                var value = args[1].ToString();
                presence.Add(["leave", value[..^37], value[^36..]]);
                return Task.FromResult(sockets.Remove(value));
            }
            if (method.Name == "CreateTransaction") return MongoRead.Mock<ITransaction>((operation, parameters) =>
            {
                if (operation.Name == "ExecuteAsync") return Task.FromResult(true);
                Assert.IsTrue(parameters[0].ToString().StartsWith("activities:chat:presence:"));
                switch (operation.Name)
                {
                    case "SortedSetRemoveRangeByScoreAsync":
                        Assert.AreEqual(double.NegativeInfinity, parameters[1]);
                        Assert.AreEqual(1000d, parameters[2]);
                        return Task.FromResult(0L);
                    case "SortedSetAddAsync":
                        var value = parameters[1].ToString();
                        Assert.AreEqual(1090d, parameters[2]);
                        presence.Add(["join", value[..^37], value[^36..]]);
                        return Task.FromResult(sockets.Add(value));
                    case "KeyExpireAsync":
                        Assert.AreEqual(System.TimeSpan.FromSeconds(100), parameters[1]);
                        return Task.FromResult(true);
                    case "SortedSetRangeByRankAsync":
                        return Task.FromResult(sockets.Select(v => (RedisValue)v).ToArray());
                    default:
                        throw new System.NotSupportedException(operation.Name);
                }
            });
            Assert.AreEqual("ExecuteAsync", method.Name);
            Assert.AreEqual("XADD", args[0]);
            writes.Add((object[])args[1]);
            if (failFirst && writes.Count == 1) return Task.FromException<RedisResult>(new RedisConnectionException(
                ConnectionFailureType.SocketFailure, CommandFlags.None, "stream offline", null, CommandStatus.Sent));
            return Task.FromResult<RedisResult>(null);
        });
        return RedisFixture.Services(redis);
    }

    [TestMethod]
    public async Task DirectSendRepairsPeerAfterCheckingApprovalAndCountingUnreadHistory()
    {
        foreach (var (failure, status) in new[] { ("permission", 503), ("denied", 403), ("count", 503), ("copy", 503), ("", 200) })
        {
            var viewer = new Doc("userId", "v");
            var room = new Doc("_id", "mine").Add("id", "room").Add("ownerUserId", "v")
                .Add("channelType", "contact").Add("memberIds", new BsonArray { "v", "p" });
            var permission = new MongoRead.Script("chatAccess") {
                Failure = failure == "permission" ? "find" : null,
                Rows = failure == "denied" ? [] : [new Doc("status", "approved")]
            };
            var policies = new MongoRead.Script("accessPolicyDefinitions") {
                Rows = [new Doc("permission", "chat.message.create").Add("resourceType", "chat").Add("grants", new BsonArray())],
                Related = permission
            };
            var users = new MongoRead.Script("users") { Rows = [viewer, new Doc("userId", "p")], Related = policies };
            var rooms = new MongoRead.Script("chats") { Rows = [room], Related = users };
            var messages = new MongoRead.Script("chatMessages") { Total = 3, Failure = failure, Related = rooms };
            var writes = new List<object[]>();
            using var services = RecordingRedis(writes);
            var ctx = new DefaultHttpContext { RequestServices = services };
            ctx.Items[typeof(Clients)] = messages.Database();
            int repairs = 0, inserts = 0;
            messages.Insert = _ => inserts++;
            rooms.Update = (filter, update) => {
                repairs++;
                var key = new Doc("_id", "chat-owner-copy:" + Bootstrap.NameUuid("p|room"));
                Assert.AreEqual(key, filter);
                var copy = update["$setOnInsert"].AsBsonDocument;
                Assert.AreEqual(key["_id"], copy["_id"]);
                Assert.AreEqual("p", copy.Text("ownerUserId"));
                Assert.AreEqual(3, copy["unread"].AsInt32);
                if (failure == "copy") throw new MongoDB.Driver.MongoException("copy");
                return new MongoDB.Driver.UpdateResult.Acknowledged(1, 1, null);
            };
            Doc summary = null, counter = null;
            rooms.Bulk = batch => summary = ((UpdateModel)batch.Last()).Update.Render(rooms.Render).AsBsonDocument;
            users.Bulk = batch => counter = ((UpdateModel)batch.Single()).Update.Render(users.Render).AsBsonDocument;
            try
            {
                var result = await Messages.Write(ctx, viewer, "room", new Doc("text", "hello"));
                Assert.AreEqual(200, status);
                Assert.AreEqual("hello", result["text"]);
            }
            catch (BadHttpRequestException e) { Assert.AreEqual(status, e.StatusCode); }
            Assert.AreEqual(failure is "copy" or "" ? 1 : 0, repairs);
            Assert.AreEqual(status == 200 ? 1 : 0, inserts);
            Assert.AreEqual(inserts, writes.Count);
            if (status != 200) continue;
            Assert.AreEqual(new Doc("_id", "1:pv").Add("status", "approved"), permission.Filter);
            Assert.AreEqual(1, messages.Counts);
            Assert.AreEqual(1, summary["$inc"]["unread"].AsInt32);
            Assert.AreEqual(1, counter["$inc"]["activities.chat.contacts"].AsInt32);
            var payload = Doc.Parse((string)writes.Single()[6]);
            Assert.AreEqual(new Doc("v", true).Add("p", true), payload["recipientIds"]);
            rooms.Rows.Add(new Doc(room.Elements) { ["_id"] = "peer", ["ownerUserId"] = "p", ["unread"] = int.MaxValue });
            counter = null;
            await Messages.Write(ctx, viewer, "room", new Doc("text", "limit"));
            Assert.AreEqual(1, repairs);
            Assert.AreEqual(new Doc("revision", 1), summary["$inc"].AsBsonDocument);
            Assert.IsNull(counter);
        }
    }

    [TestMethod]
    public async Task SendAndChangesRebuildSearchFieldsAndOnlyDebitOnce()
    {
        var viewer = new Doc("userId", "v").Add("name", "Viewer Alex").Add("gender", "Female");
        var room = new Doc("_id", "mine").Add("id", "room").Add("ownerUserId", "v").Add("channelType", "contact").Add("unread", 2);
        var policies = new MongoRead.Script("accessPolicyDefinitions") {
            Rows = [new Doc("permission", "message").Add("resourceType", "chat").Add("grants", new BsonArray())]
        };
        var users = new MongoRead.Script("users") { Rows = [viewer, new Doc("userId", "p")], Related = policies };
        var rooms = new MongoRead.Script("chats") { Rows = [room], Related = users };
        var messages = new MongoRead.Script("chatMessages") { Related = rooms };
        var writes = new List<object[]>();
        using var services = RecordingRedis(writes, failFirst: true);
        var ctx = new DefaultHttpContext { RequestServices = services };
        ctx.Items[typeof(Clients)] = messages.Database();
        var stored = new Doc();
        bool latest = true;
        var summaries = new List<Doc>();
        var counters = new List<Doc>();
        var hidden = new List<Doc>();
        rooms.Bulk = batch => {
            var op = (UpdateModel)batch.Single();
            Assert.AreEqual(new Doc("_id", "mine").Add("archivedAtIso", BsonNull.Value), op.Filter.Render(rooms.Render));
            summaries.Add(op.Update.Render(rooms.Render).AsBsonDocument);
        };
        users.Bulk = batch => counters.Add(((UpdateModel)batch.Single()).Update.Render(users.Render).AsBsonDocument);
        messages.Insert = item => stored = item.DeepClone().AsBsonDocument;
        messages.SelectRows = filter => {
            if (filter.Text("id") == "source")
            {
                Assert.AreEqual(new Doc("chatId", "room").Add("id", "source"), filter);
                Assert.AreEqual(new Doc("id", "source").Add("sender", "").Add("text", ""), stored["replyTo"].AsBsonDocument);
                return [new Doc("sender", "Peer").Add("senderAvatar", new Doc("id", "p")).Add("text", "full")];
            }
            return latest || filter.Contains("id") ? [stored.DeepClone().AsBsonDocument] : [];
        };
        rooms.Update = messages.Update = (filter, update) => {
            if (filter.Contains("_id")) {
                Assert.AreEqual(stored["_id"], filter["_id"]);
                stored.Merge(update["$set"].AsBsonDocument, true);
            } else hidden.Add(filter);
            return new MongoDB.Driver.UpdateResult.Acknowledged(1, 1, null);
        };
        async Task<JsonElement> Apply(string action, Doc data) => JsonSerializer.SerializeToElement(
            await Messages.Write(ctx, viewer, "room", data, action, stored.Text("id"), " client "));
        foreach (var invalid in new BsonValue[] { "bad", new BsonArray { BsonNull.Value, new Doc("type", "image") } })
        {
            try
            {
                await Apply("send", new Doc("attachments", invalid));
                Assert.Fail("Unexpected send");
            }
            catch (BadHttpRequestException e) { Assert.AreEqual(400, e.StatusCode); }
        }
        Assert.AreEqual(0, stored.ElementCount);
        var files = new BsonArray {
            new Doc("type", " IMAGE ").Add("entityId", " file ").Add("title", " Photo ").Add("sizeBytes", -5).Add("lifecycleRevision", 9),
            new Doc("type", "image").Add("entityId", "file").Add("id", " thumb ").Add("previewUrl", " link ").Add("status", " unavailable "),
            new Doc("type", "voice"), new Doc("title", "missing"), BsonNull.Value
        };
        var reply = new Doc("id", " source ").Add("text", " excerpt ").Add("sender", "forged");
        var sent = await Apply("send", new Doc("attachments", files).Add("replyTo", reply));
        Assert.AreEqual("Peer", sent.GetProperty("replyTo").GetProperty("sender").GetString());
        Assert.AreEqual("excerpt", sent.GetProperty("replyTo").GetProperty("text").GetString());
        Assert.AreEqual("p", stored["replyTo"]["senderId"].AsString);
        var sentAt = System.DateTimeOffset.Parse(stored.Text("sentAtIso")).UtcDateTime;
        var expectedTime = $"{(sentAt.Hour + 11) % 12 + 1}:{sentAt.Minute:00} {(sentAt.Hour < 12 ? "AM" : "PM")}";
        Assert.AreEqual(expectedTime, stored.Text("time"));
        var attachments = stored.List("attachments");
        Assert.AreEqual(2, attachments.Count);
        var image = attachments[0].AsBsonDocument;
        Assert.IsTrue(System.Guid.TryParse(image["id"].AsString, out _));
        Assert.AreEqual("Photo", image["title"].AsString);
        Assert.AreEqual("available", image["status"].AsString);
        Assert.AreEqual(0L, image["sizeBytes"].AsInt64);
        Assert.IsFalse(image.Contains("lifecycleRevision"));
        Assert.AreEqual("thumb", attachments[1]["id"].AsString);
        Assert.AreEqual("unavailable", attachments[1]["status"].AsString);
        Assert.AreEqual("link", attachments[1]["previewUrl"].AsString);
        Assert.AreEqual("VA", sent.GetProperty("senderInitials").GetString());
        Assert.AreEqual("woman", sent.GetProperty("senderGender").GetString());
        Assert.AreEqual("client", stored.Text("clientId"));
        Assert.AreEqual(new BsonArray { "image:file" }, stored.List("messageAttachmentKeys"));
        Assert.AreEqual(0, summaries[0]["$set"]["unread"].AsInt32);
        Assert.AreEqual(-2, counters[0]["$inc"]["activities.chat.contacts"].AsInt32);
        var first = await Apply("edit", new Doc("text", " first "));
        Assert.AreEqual("first", first.GetProperty("text").GetString());
        var edited = stored.Text("editedAtIso");
        await Apply("edit", new Doc("text", "second"));
        Assert.AreEqual(new Doc("text", "first").Add("editedAtIso", edited), stored["previousText"][1]);
        foreach (bool pinned in new[] { true, false }) {
            await Apply("pin", new Doc("pinned", pinned));
            Assert.AreEqual(pinned ? "v" : "", stored.Text("pinnedByUserId"));
            Assert.AreEqual(pinned, stored.Text("pinnedAtIso") != "");
        }
        stored["reactions"] = new BsonArray { new Doc("userId", " p ").Add("emoji", "p"), new Doc("userId", "v").Add("emoji", "old") };
        await Apply("reaction", new Doc("emoji", " yes "));
        Assert.AreEqual(new BsonArray { "p", "v" }, stored.List("messageReactionUserIds"));
        Assert.AreEqual("VA", stored["reactions"][1]["userInitials"].AsString);
        Assert.AreEqual("woman", stored["reactions"][1]["userGender"].AsString);
        Assert.AreEqual("yes", stored["reactions"][1]["emoji"].AsString);
        await Apply("reaction", new Doc());
        Assert.AreEqual(new BsonArray { "p" }, stored.List("messageReactionUserIds"));
        stored.Remove("attachments");
        await Apply("attachments", new Doc("attachments", new BsonArray {
            new Doc("type", "event").Add("entityId", "e").Add("url", " event "), new Doc("type", "link").Add("url", "local")
        }));
        Assert.AreEqual(new BsonArray { "event:e" }, stored.List("messageAttachmentKeys"));
        static Doc Poll(params object[] ids) => new Doc("type", "poll").Add("id", "vote").Add("title", "Choose")
            .Add("description", JsonSerializer.Serialize(new { options = new[] { new { id = "yes", votes = ids.Select(userId => new { userId }) } } }));
        stored["attachments"] = new BsonArray { Poll("p", 1), BsonNull.Value, new Doc("entityId", "no-kind") };
        var voted = await Apply("attachments", new Doc("attachments", new BsonArray { Poll("v") }));
        Assert.AreEqual(new BsonArray { "p", "1", "v" }, stored.List("pollVoterUserIds"));
        Assert.AreEqual(2, voted.GetProperty("attachments").GetArrayLength());
        Assert.AreEqual(new BsonArray(), stored.List("messageAttachmentKeys"));
        var poll = Doc.Parse(voted.GetProperty("attachments")[0].GetProperty("description").GetString());
        Assert.AreEqual(new Doc("userId", 1), poll["options"][0]["votes"][1].AsBsonDocument);
        Assert.AreEqual("Viewer Alex", poll["options"][0]["votes"][2]["name"].AsString);
        latest = false;
        await Apply("delete", new Doc());
        Assert.AreEqual(9, summaries.Count);
        foreach (var update in summaries.Skip(1)) {
            Assert.AreEqual(new Doc("revision", 1), update["$inc"]);
            Assert.IsFalse(update["$set"].AsBsonDocument.Contains("unread"));
        }
        Assert.AreEqual(1, counters.Count);
        Assert.AreEqual(2, hidden.Count);
        foreach (var field in new[] { "messageAttachmentKeys", "pollVoterUserIds", "messageReactionUserIds", "previousText" })
            Assert.AreEqual(new BsonArray(), stored[field]);
        Assert.AreEqual(10, writes.Count);
        var payload = Doc.Parse((string)writes.Last()[6]);
        Assert.AreEqual("", payload.Text("text"));
        Assert.IsFalse(payload.Contains("messageAttachmentKeys"));
    }

    [TestMethod]
    public async Task OnlyStableSendsReplayStoredMessagesWithoutAnotherNotification()
    {
        var owner = new Doc("userId", "v");
        var policy = new MongoRead.Script("accessPolicyDefinitions") {
            Rows = [new Doc("permission", "message").Add("resourceType", "chat").Add("grants", new BsonArray())]
        };
        var users = new MongoRead.Script("users") { Rows = [owner], Related = policy };
        var rooms = new MongoRead.Script("chats") {
            Rows = [new Doc("id", "room").Add("ownerUserId", "v")], Related = users
        };
        var messages = new MongoRead.Script("chatMessages") { Related = rooms };
        int code = 11000;
        Doc inserted = null;
        messages.Insert = item => {
            inserted = item;
            var failure = MongoRead.WriteFailure(code);
            // An unconfirmed write without a server write error cannot prove a duplicate.
            if (code == 0) throw new MongoDB.Driver.MongoWriteException(failure.ConnectionId, null, null, null);
            throw failure;
        };
        messages.SelectRows = filter => {
            Assert.AreEqual(new Doc("_id", inserted["_id"]).Add("senderAvatar.id", "v"), filter);
            return messages.Finds == 1 ? [new Doc(inserted.Elements).Set("text", "original")] : [];
        };
        var ctx = new DefaultHttpContext();
        ctx.Items[typeof(Clients)] = messages.Database();
        async Task<JsonElement> Retry(string client) => JsonSerializer.SerializeToElement(
            await Messages.Write(ctx, owner, "room", new Doc("text", "retry"), client: client));
        foreach (var data in new[] { new Doc(), new Doc("type", "message").Add("text", " "), new Doc("type", "unknown") })
            Assert.IsNull(await ChatRooms.Receive(ctx, owner, "room", data));
        var ack = await ChatRooms.Receive(ctx, owner, "room",
            new Doc("type", " MESSAGE ").Add("text", "retry").Add("clientId", " client "));
        var original = JsonSerializer.SerializeToElement(ack["message"]);
        Assert.AreEqual("ack", ack["type"]);
        Assert.AreEqual("room", ack["chatId"]);
        Assert.AreEqual(original.GetProperty("id").GetString(), ack["messageId"]);
        Assert.AreEqual("client", ack["clientId"]);
        Assert.IsNull(ack["read"]);
        Assert.IsNull(ack["typing"]);
        Assert.IsNull(ack["error"]);
        Assert.AreEqual("original", original.GetProperty("text").GetString());
        Assert.IsTrue(original.GetProperty("mine").GetBoolean());
        Assert.AreEqual("v", original.GetProperty("senderName").GetString());
        Assert.AreEqual("client", inserted.Text("clientId"));
        foreach (var (client, failure, error) in new[] {
            ("client", 11000, ""), ("client", 11000, "find"), (" ", 11000, ""), ("client", 121, ""), ("client", 0, "")
        }) {
            code = failure;
            messages.Failure = error;
            var unavailable = await Assert.ThrowsAsync<BadHttpRequestException>(() => Retry(client));
            Assert.AreEqual(503, unavailable.StatusCode);
            Assert.AreEqual(client.Trim() != "", original.GetProperty("id").GetString() == inserted.Text("id"));
        }
        Assert.AreEqual(3, messages.Finds);
    }

    [TestMethod]
    public async Task ReadReceiptsOnlyCountChangedMessagesAndUseTheAccountInbox()
    {
        var writes = new List<object[]>();
        using var services = RecordingRedis(writes);
        var ctx = new DefaultHttpContext { RequestServices = services };
        var user = new Doc("userId", "v").Add("accountUserId", "parent").Add("name", "Viewer Alex")
            .Add("gender", "Female").Add("images", new BsonArray { " photo " });
        var chat = new Doc("id", "room").Add("ownerUserId", "v").Add("channelType", "contact").Add("unread", 10);
        var messages = new MongoRead.Script("chatMessages");
        var notifications = messages.Related = new MongoRead.Script("userNotifications");
        var chats = notifications.Related = new MongoRead.Script("chats");
        var users = chats.Related = new MongoRead.Script("users");
        ctx.Items[typeof(Clients)] = messages.Database();
        var updates = new List<Doc>();
        var alerts = new List<Doc>();
        var counters = new List<(string User, Doc Change)>();
        var matches = new List<BsonValue>();
        int seen = 0, changed = 1;
        Doc before = new Doc("unread", 3).Add("channelType", "supportCase");
        messages.Update = (filter, change) =>
        {
            updates.Add(filter);
            var modified = filter.Contains("id") ? (filter.Text("id") == "race" ? 0 : 1) : seen;
            return new MongoDB.Driver.UpdateResult.Acknowledged(1, modified, null);
        };
        notifications.PipelineUpdate = (filter, steps) =>
        {
            alerts.Add(filter);
            Assert.AreEqual("parent", steps[0]["$set"]["updatedUser"]["$literal"].AsString);
            return new MongoDB.Driver.UpdateResult.Acknowledged(1, changed, null);
        };
        users.Update = (filter, change) =>
        {
            counters.Add((filter.Text("userId"), change["$inc"].AsBsonDocument));
            return new MongoDB.Driver.UpdateResult.Acknowledged(1, 1, null);
        };
        chats.FindAndUpdate = (filter, pipeline, _) => { matches.Add(pipeline); return before; };
        List<Doc> rows = [
            new Doc(), new Doc("id", "own").Add("senderAvatar", new Doc("id", " v ")),
            new Doc("id", "deleted").Add("deletedAtIso", "now"),
            new Doc("id", "seen").Add("readBy", new BsonArray { new Doc("id", " v ") }),
            new Doc("id", "indexed").Add("messageReadByUserIds", new BsonArray { "v" }),
            new Doc("id", "race"), new Doc("id", "first"), new Doc("id", "second")
        ];
        var receipt = await Messages.Mark(ctx, user, chat, rows, false);
        CollectionAssert.AreEqual(new[] { "first", "second" }, (List<string>)receipt["messageIds"]);
        Assert.AreEqual(1, receipt["unread"]);
        Assert.AreEqual("photo", receipt["userImageUrl"]);
        Assert.AreEqual(new Doc("id", "v").Add("initials", "VA").Add("gender", "woman"), rows[6]["readBy"][0]);
        Assert.AreEqual("v", rows[7]["messageReadByUserIds"][0].AsString);
        Assert.IsFalse(rows[5].Contains("readBy"));
        Assert.AreEqual(3, updates.Count);
        Assert.AreEqual("parent", alerts[0].Text("recipientUserId"));
        Assert.AreEqual(new BsonArray { "first", "second" }, alerts[0]["payload.messageId"]["$in"]);
        Assert.AreEqual("parent", counters[0].User);
        Assert.AreEqual(-1L, counters[0].Change["activities.notifications"].ToInt64());
        Assert.AreEqual(-2, counters[1].Change["activities.chat.appSupport"].ToInt32());
        Assert.AreEqual(2, matches[0][0]["$set"]["unread"]["$max"][1]["$subtract"][1].ToInt32());
        Assert.AreEqual(new BsonArray { "first", "second" }, Doc.Parse((string)writes[0][6])["messageIds"]);
        Assert.IsNull(await Messages.Mark(ctx, user, chat, rows, false, "race"));
        Assert.AreEqual(1, alerts.Count);
        changed = 0;
        before = null;
        chat["unread"] = 0;
        Assert.IsNull(await Messages.Mark(ctx, user, chat, [], true));
        Assert.IsNull(await Messages.Mark(ctx, user, chat, [rows[5]], true));
        chat["unread"] = 10;
        Assert.AreEqual(0, (await Messages.Mark(ctx, user, chat, [], true))["unread"]);
        Assert.AreEqual(1, writes.Count);
        before = chat;
        seen = 2;
        Assert.AreEqual(0, (await Messages.Mark(ctx, user, chat, [new Doc("id", "m")], true))["unread"]);
        Assert.IsFalse(updates[^1].Contains("id"));
        Assert.IsFalse(alerts[^1].Contains("payload.messageId"));
        Assert.AreEqual(-10, counters[^1].Change["activities.chat.contacts"].AsInt32);
        Assert.AreEqual(0, matches[^1][0]["$set"]["unread"].AsInt32);
        chat["ownerUserId"] = "other";
        await Messages.Mark(ctx, user, chat, [new Doc("id", "m")], false);
        Assert.AreEqual(3, matches.Count);
        await Messages.Mark(ctx, user, chat, [new Doc("id", "m")], true);
        Assert.AreEqual(3, matches.Count);
        Assert.AreEqual(2, counters.Count(c => c.User == "v"));
        chat["ownerUserId"] = "v";
        before = new Doc("unread", 1).Add("channelType", "appSupport");
        await Messages.Mark(ctx, user, chat, [new Doc("id", "support")], true);
        Assert.AreEqual(-1, counters[^1].Change["activities.chat.appSupport"].AsInt32);
    }

    [TestMethod]
    public async Task ReadingAnActivePageLimitsReceiptsForOffsetsCursorsAndNotificationTargets()
    {
        const string sent = "2026-01-03T08:00:00Z";
        var user = new Doc("userId", "v").Add("accountUserId", "parent");
        var room = new Doc("ownerUserId", "v").Add("id", "room").Add("channelType", "event").Add("unread", 4);
        var rooms = new MongoRead.Script("chats") { Rows = [room], FindAndUpdate = (_, _, _) => room };
        var messages = rooms.Related = new MongoRead.Script("chatMessages") { Total = 1 };
        var users = messages.Related = new MongoRead.Script("users") { Rows = [user] };
        var inbox = users.Related = new MongoRead.Script("userNotifications") { Total = 2 };
        var writes = new List<object[]>();
        using var services = RecordingRedis(writes);
        var ctx = new DefaultHttpContext { RequestServices = services };
        ctx.Items[typeof(Clients)] = rooms.Database();
        bool whole = false;
        int marked = 0;
        messages.Update = (filter, _) => {
            Assert.AreEqual(!whole, filter.Contains("id"));
            marked++;
            return new MongoDB.Driver.UpdateResult.Acknowledged(1, 1, null);
        };
        inbox.PipelineUpdate = (filter, _) => {
            Assert.AreEqual("parent", filter.Text("recipientUserId"));
            Assert.AreEqual(!whole, filter.Contains("payload.messageId"));
            return new MongoDB.Driver.UpdateResult.Acknowledged(1, 0, null);
        };
        users.Update = (filter, change) => {
            Assert.AreEqual("v", filter.Text("userId"));
            Assert.AreEqual(whole ? -4 : -1, change["$inc"]["activities.chats"].AsInt32);
            Assert.AreEqual(2, change["$inc"].AsBsonDocument.ElementCount);
            return new MongoDB.Driver.UpdateResult.Acknowledged(1, 1, null);
        };
        var anchor = System.Uri.EscapeDataString(JsonSerializer.Serialize(new { id = "z", at = sent }));
        foreach (var query in new[] { "?cursor=2", "?cursor=" + anchor, "?targetMessageId=m", "" })
        {
            messages.Rows = [new Doc("id", "m").Add("sentAtIso", sent).Add("senderAvatar", new Doc("id", "p"))];
            ctx.Request.QueryString = new QueryString(query);
            whole = query == "";
            var result = JsonSerializer.SerializeToElement(await Messages.History(ctx, user, "room", true));
            Assert.AreEqual(2, result.GetProperty("notificationUnread").GetInt32());
            Assert.AreEqual(whole ? 0 : 3, result.GetProperty("read").GetProperty("unread").GetInt32());
            Assert.AreEqual("m", result.GetProperty("read").GetProperty("messageIds")[0].GetString());
        }
        messages.Rows = [];
        Assert.IsNull((await Messages.History(ctx, user, "room", true))["read"]);
        Assert.AreEqual("parent", inbox.CountFilter.Text("recipientUserId"));
        user.Remove("accountUserId");
        await Messages.History(ctx, user, "room");
        Assert.AreEqual("v", inbox.CountFilter.Text("recipientUserId"));
        Assert.AreEqual(4, marked);
        Assert.AreEqual(4, writes.Count);
    }

    [TestMethod]
    public async Task SocketActivityUsesCurrentProfileAndOnlyDistinctMessageIds()
    {
        var user = new Doc("userId", "viewer").Add("gender", " Female ");
        var messages = new MongoRead.Script("chatMessages");
        var rooms = new MongoRead.Script("chats") {
            Rows = [new Doc("id", "room").Add("ownerUserId", "viewer").Add("channelType", "contact")],
            Related = messages
        };
        var writes = new List<object[]>();
        using var services = RecordingRedis(writes);
        var ctx = new DefaultHttpContext { RequestServices = services };
        ctx.Items[typeof(Clients)] = rooms.Database();
        await ChatRooms.Receive(ctx, user, "room", new Doc("type", " TYPING ").Add("typing", true));
        var signal = Doc.Parse((string)writes[0][6]);
        Assert.AreEqual("viewer", signal.Text("senderName"));
        Assert.AreEqual("VI", signal.Text("senderInitials"));
        Assert.AreEqual("woman", signal.Text("senderGender"));
        Assert.IsTrue(signal.Flag("typing"));
        user["name"] = " Ada Smith ";
        await ChatRooms.Receive(ctx, user, "room", new Doc("type", "typing"));
        var stopped = Doc.Parse((string)writes[1][6]);
        Assert.AreEqual("AS", stopped.Text("senderInitials"));
        Assert.IsFalse(stopped.Flag("typing"));
        foreach (var ids in new[] { new BsonArray(), new BsonArray { " ", BsonNull.Value }, new BsonArray { " m ", "m", "", "0" } })
            Assert.IsNull(await ChatRooms.Receive(ctx, user, "room", new Doc("type", "read").Add("messageIds", ids)));
        Assert.AreEqual(1, messages.Finds);
        Assert.AreEqual(new BsonArray { "m", "0" }, messages.Filter["id"]["$in"]);
        rooms.Rows = [];
        var denied = await Assert.ThrowsAsync<BadHttpRequestException>(() =>
            ChatRooms.Receive(ctx, user, "room", new Doc("type", "typing")));
        Assert.AreEqual(404, denied.StatusCode);
        Assert.AreEqual(2, writes.Count);
    }

    [TestMethod]
    public async Task PublishChecksTheAudienceBeforeWritingToRedis()
    {
        var users = new MongoRead.Script("users")
        {
            Rows = [new Doc("userId", "a").Add("blockedUserIds", new BsonArray { "s" })]
        };
        var writes = new List<object[]>();
        using var services = RecordingRedis(writes);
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
