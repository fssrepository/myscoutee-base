using System;
using System.Collections.Generic;
using System.Linq;
using System.Threading;
using System.Threading.Tasks;
using StackExchange.Redis;
using Microsoft.AspNetCore.Http;
using Microsoft.VisualStudio.TestTools.UnitTesting;
using MongoDB.Bson;
using MongoDB.Driver;
using Doc = MongoDB.Bson.BsonDocument;

namespace MyScoutee.Tests;

[TestClass]
public sealed class ChatNotificationTest
{
    [TestMethod]
    public void OnlyValidDestinationsAtFiniteCoordinatesReachDelivery()
    {
        var select = typeof(ChatAlerts).GetMethod("Devices",
            System.Reflection.BindingFlags.NonPublic | System.Reflection.BindingFlags.Static)
            .CreateDelegate<Func<Doc, IEnumerable<(string Id, string Token)>>>();
        Doc Active() => new Doc("notificationsEnabled", true);
        var rows = new BsonArray {
            BsonNull.Value, false, new Doc(), Active().Add("firebaseToken", "f").Add("huaweiToken", "h"),
            Active().Add("firebaseToken", "ios:internal"), Active().Add("huaweiToken", new string('x', 8189)),
            Active().Add("deviceId", " d ").Add("firebaseToken", " valid ").Add("platform", " ios-native "),
            Active().Add("deviceId", "second").Add("huaweiToken", " two "),
            Active().Add("deviceId", "third").Add("firebaseToken", "three")
        };
        Doc User(BsonValue longitude) => new Doc("devices", rows)
            .Add("locationCoordinates", new Doc("latitude", 0).Add("longitude", longitude));
        var expected = new[] { ("d", "ios:valid"), ("second", "hms:two"), ("third", "three") };
        CollectionAssert.AreEqual(expected, select(User(2.5)).ToArray());
        CollectionAssert.AreEqual(expected, select(User(2L)).ToArray());
        foreach (var invalid in new BsonValue[] { BsonNull.Value, "1", true, double.NaN, double.PositiveInfinity })
            Assert.AreEqual(0, select(User(invalid)).Count());
    }

    [TestMethod]
    public async Task PresenceRenewsTheSameSocketAndLeavesEvenIfRedisFails()
    {
        var clock = new NotificationJobsTest.Clock();
        var track = typeof(ChatAlerts).GetMethod("TrackPresence",
            System.Reflection.BindingFlags.NonPublic | System.Reflection.BindingFlags.Static)
            .CreateDelegate<Func<HttpContext, string, string, CancellationToken, TimeProvider, Task>>();
        var presence = new List<string[]>();
        using var services = ChatStreamTest.RecordingRedis([], presence: presence);
        var ctx = new DefaultHttpContext { RequestServices = services };
        using var stop = new CancellationTokenSource();
        var loop = track(ctx, "room", "owner", stop.Token, clock);
        Assert.AreEqual(TimeSpan.FromSeconds(30), clock.Delay);
        clock.Fire();
        stop.Cancel();
        await loop.WaitAsync(TimeSpan.FromSeconds(2));
        CollectionAssert.AreEqual(new[] { "join", "join", "leave" }, presence.Select(row => row[0]).ToArray());
        Assert.AreEqual(1, presence.Select(row => row[2]).Distinct().Count());

        var attempts = new List<string>();
        var redis = MongoRead.Mock<IDatabase>((method, _) => {
            attempts.Add(method.Name);
            throw new RedisConnectionException(ConnectionFailureType.SocketFailure, CommandFlags.None, "offline", null, CommandStatus.Sent);
        });
        using var unavailable = RedisFixture.Services(redis);
        ctx = new DefaultHttpContext { RequestServices = unavailable };
        await ChatAlerts.Track(ctx, "room", "owner", stop.Token);
        using var cancel = new CancellationTokenSource();
        loop = track(ctx, "room", "owner", cancel.Token, clock);
        cancel.Cancel();
        await loop;
        CollectionAssert.AreEqual(new[] { "SortedSetRemoveAsync", "ExecuteAsync", "SortedSetRemoveAsync" }, attempts);

        attempts.Clear();
        var interrupted = MongoRead.Mock<IDatabase>((method, _) => {
            attempts.Add(method.Name);
            if (method.Name == "SortedSetRemoveAsync") return Task.FromResult(true);
            throw new OperationCanceledException("external timeout");
        });
        using var interruptedServices = RedisFixture.Services(interrupted);
        ctx = new DefaultHttpContext { RequestServices = interruptedServices };
        await Assert.ThrowsAsync<OperationCanceledException>(() => track(ctx, "room", "owner", CancellationToken.None, clock));
        CollectionAssert.AreEqual(new[] { "ExecuteAsync", "SortedSetRemoveAsync" }, attempts);
    }

    [TestMethod]
    public async Task PendingMergeKeepsPriorDevicesAndCountsOnlyNewInboxEntries()
    {
        var counters = new List<BsonArray>();
        var deployment = new MongoRead.Script("deploymentConfigurations");
        var users = deployment.Related = new MongoRead.Script("users") {
            Rows = [new Doc("userId", "first"), new Doc("userId", "second")],
            Update = (filter, _) => {
                counters.Add(filter["userId"]["$in"].AsBsonArray);
                return new UpdateResult.Acknowledged(1, 1, null);
            }
        };
        var inserted = new List<Doc>();
        var previous = new Doc("_id", "old").Add("recipientUserIds", new BsonArray { "first" })
            .Add("firebaseDeliveryRequested", false).Add("nextRetryAt", "later");
        var saved = new Doc("_id", "old").Add("syncKey", "prior");
        var outbox = users.Related = new MongoRead.Script("notificationOutbox") {
            Rows = [previous], Insert = inserted.Add,
            FindAndUpdate = (filter, change, options) => {
                Assert.AreEqual(new Doc("_id", "old").Add("status", "pending"), filter);
                Assert.AreEqual(ReturnDocument.After, options.ReturnDocument);
                var steps = change.AsBsonArray;
                var fields = steps[0]["$set"].AsBsonDocument;
                Assert.AreEqual("me", fields["updatedUser"]["$literal"].AsString);
                Assert.AreEqual(new BsonArray { "first", "second" }, fields["recipientUserIds"]["$setUnion"][1]["$literal"].AsBsonArray);
                if (previous.Contains("deliveryStrategy"))
                {
                    Assert.HasCount(1, steps);
                    Assert.IsFalse(fields.Contains("firebaseDevices"));
                    Assert.AreEqual(fields["updatedDate"], fields["nextRetryAt"]);
                }
                else
                {
                    Assert.AreEqual("later", fields["nextRetryAt"].AsString);
                    Assert.AreEqual(new Doc("second", new Doc()), fields["firebaseDevices"]["$mergeObjects"][0]["$literal"].AsBsonDocument);
                    var threshold = new Doc("$gte", new BsonArray { new Doc("$size", "$recipientUserIds"), 3 });
                    Assert.AreEqual(new BsonArray { threshold, "multicast", "direct" }, steps[1]["$set"]["deliveryStrategy"]["$cond"].AsBsonArray);
                }
                return saved;
            }
        };
        var keys = new List<string>();
        var inbox = outbox.Related = new MongoRead.Script("userNotifications") { BulkUpserts = [1] };
        inbox.Bulk = batch => keys.Add(((UpdateOneModel<Doc>)batch.First()).Filter.Render(inbox.Render)["syncKey"].AsString);
        using var services = ChatStreamTest.RecordingRedis([]);
        var ctx = new DefaultHttpContext { RequestServices = services };
        ctx.Items[typeof(Clients)] = deployment.Database();
        ctx.Request.Headers["X-App-Session-Kind"] = "demo";
        Task Retry() => ChatAlerts.Notify(ctx, "room", [new Doc("ownerUserId", "second").Add("memberIds", new BsonArray { "first" })],
            new Dictionary<string, object> { ["senderId"] = "me", ["id"] = "m" });
        await Retry();
        StringAssert.StartsWith(outbox.Filter.Text("collapseKey"), "chat-message:chat:room:chat-members:");
        Assert.AreEqual("pending", outbox.Filter.Text("status"));
        Assert.AreEqual(new Doc("createdDate", 1), outbox.Options.Sort.Render(outbox.Render));
        previous.Remove("firebaseDeliveryRequested");
        previous.Remove("nextRetryAt");
        previous.Add("deliveryStrategy", "topic");
        saved.Remove("syncKey");
        inbox.BulkUpserts = [];
        await Retry();
        Assert.AreEqual(new BsonArray { "second" }, counters.Single());
        CollectionAssert.AreEqual(new[] { "prior:first", "old:first" }, keys);
        Assert.IsEmpty(inserted);
        saved = null;
        await Retry();
        Assert.HasCount(1, inserted);
        Assert.AreEqual(new BsonArray { "first", "second" }, counters.Last());
        outbox.FindAndUpdate = (_, _, _) => throw new MongoException("offline");
        await Assert.ThrowsAsync<MongoException>(Retry);
        Assert.HasCount(1, inserted);
    }

    [TestMethod]
    public async Task OnlyOfflineVisibleMembersReceiveThePreviewAndFullPayload()
    {
        var inserted = new List<Doc>();
        var deployment = new MongoRead.Script("deploymentConfigurations") {
            Rows = [new Doc("branding", new Doc("logoUrl", "logo"))]
        };
        var users = deployment.Related = new MongoRead.Script("users") {
            Rows = [
                new Doc("userId", "me").Add("blockedUserIds", new BsonArray { "blocked" }),
                new Doc("userId", "blocked"),
                new Doc("userId", "other").Add("blockedUserIds", new BsonArray { "me" }),
                new Doc("userId", "offline").Add("accountUserId", "parent"),
                new Doc("userId", "p")
            ],
            Update = (filter, update) =>
            {
                Assert.AreEqual("parent", filter["userId"]["$in"].AsBsonArray.Single().AsString);
                Assert.AreEqual(1, update["$inc"]["activities.notifications"].AsInt32);
                return new UpdateResult.Acknowledged(1, 1, null);
            }
        };
        var outbox = users.Related = new MongoRead.Script("notificationOutbox") { Insert = inserted.Add };
        var inbox = outbox.Related = new MongoRead.Script("userNotifications");
        Doc latest = null;
        inbox.Bulk = batch =>
        {
            var change = (UpdateOneModel<Doc>)batch.Single();
            var update = change.Update.Render(inbox.Render);
            latest = update["$setOnInsert"].AsBsonDocument;
            Assert.AreEqual("parent", update["$setOnInsert"]["recipientUserId"].AsString);
        };
        using var services = ChatStreamTest.RecordingRedis([]);
        var ctx = new DefaultHttpContext { RequestServices = services };
        ctx.Items[typeof(Clients)] = deployment.Database();
        ctx.Request.Headers["X-App-Session-Kind"] = "demo";
        List<Doc> rooms = [new Doc("ownerUserId", "me").Add("memberIds",
            new BsonArray { " offline ", "offline", "p", "other", "blocked", BsonNull.Value, "" })];
        var frame = new Dictionary<string, object> { ["senderId"] = "me", ["id"] = "m 1" };
        foreach (var uid in new[] { "", "me", "p", "blocked", "other" })
            await ChatAlerts.Notify(ctx, "room", [new Doc("ownerUserId", uid)], frame);
        frame["senderGender"] = " SYSTEM ";
        await ChatAlerts.Notify(ctx, "room", rooms, frame);
        Assert.AreEqual(0, inserted.Count);
        frame.Remove("senderGender");
        const string stamp = "2026-01-01T01:00:00+01:00";
        var prefix = new string('x', 136);
        foreach (var (name, text, time, body) in new[] {
            (" Ada ", new string('x', 140), stamp, "Ada: " + new string('x', 140)),
            ("Ada", new string('x', 141), stamp, "Ada: " + new string('x', 137) + "..."),
            ("Ada", prefix + "😀abc", stamp, "Ada: " + prefix + "�..."),
            ("Ada", "", "invalid", "Ada sent a message."),
            ("", "hello", "1970-01-01T00:00:00.000999Z", "hello"),
            ("", "", "", "New chat message")
        })
        {
            frame["senderName"] = name;
            frame["senderImageUrl"] = time == stamp ? " icon " : "";
            frame["sentAtIso"] = time;
            frame["text"] = text;
            await ChatAlerts.Notify(ctx, "room +~*", rooms, frame);
            var row = inserted[^1];
            Assert.AreEqual("parent", row["recipientUserIds"].AsBsonArray.Single().AsString);
            Assert.AreEqual(name == "" ? "Chat" : "Ada", row.Text("title"));
            Assert.AreEqual(body, row.Text("body"));
            Assert.AreEqual(text, row["payload"]["text"].AsString);
            Assert.AreEqual(time == stamp ? "1767225600000" : "", row.Object("payload").Text("timestampMillis"));
            Assert.AreEqual(time == stamp ? "icon" : "logo", row.Text("iconUrl"));
            Assert.AreEqual("/game?chatId=room+%2B~%2A&messageId=m+1", row.Text("clickUrl"));
        }
        Assert.AreEqual(6, inserted.Count);
        var child = users.Rows.Single(u => u.Text("userId") == "offline");
        child["workspaceGroupId"] = " team +~* ";
        await ChatAlerts.Notify(ctx, "room", rooms, frame);
        const string target = "/game?chatId=room&messageId=m+1&workspaceGroupId=team+%2B~%2A";
        Assert.AreEqual(target, inserted[^1].Text("clickUrl"));
        Assert.AreEqual(target, latest.Text("actionPath"));
        Assert.AreEqual("team +~*", latest.Object("payload").Text("workspaceGroupId"));
        users.Rows.Add(new Doc("userId", "sibling").Add("accountUserId", "parent").Add("workspaceGroupId", "another"));
        await ChatAlerts.Notify(ctx, "room", [new Doc("ownerUserId", "sibling").Add("memberIds", new BsonArray { "offline" })], frame);
        Assert.IsFalse(latest.Object("payload").Contains("workspaceGroupId"));
        Assert.AreEqual("/game?chatId=room&messageId=m+1", latest.Text("actionPath"));
        var notifyAccess = typeof(ChatAlerts).GetMethod("NotifyAccess",
            System.Reflection.BindingFlags.NonPublic | System.Reflection.BindingFlags.Static)
            .CreateDelegate<Func<HttpContext, IClientSessionHandle, Doc, string, Doc, Task>>();
        var invite = new Doc("_id", "pair").Add("version", 0).Add("status", "pending").Add("requestedAtIso", "request");
        await notifyAccess(ctx, null, invite, "me", child);
        Assert.AreEqual("/game?workspaceGroupId=team+%2B~%2A", latest.Text("actionPath"));
        Assert.AreEqual("contact-chat-requested", latest.Text("kind"));
        invite["status"] = "approved";
        invite["version"] = 1;
        invite["decidedAtIso"] = "decision";
        await notifyAccess(ctx, null, invite, "me", new Doc("userId", "parent"));
        Assert.AreEqual("/game", latest.Text("actionPath"));
        Assert.AreEqual("decision", latest.Text("createdDate"));
        var parent = new Doc("userId", "parent")
            .Add("locationCoordinates", new Doc("latitude", 0).Add("longitude", 0))
            .Add("devices", new BsonArray {
                new Doc("notificationsEnabled", true).Add("deviceId", "0").Add("huaweiToken", "one"),
                new Doc("notificationsEnabled", true).Add("deviceId", "web").Add("firebaseToken", "two"),
                new Doc("notificationsEnabled", true).Add("deviceId", " ").Add("firebaseToken", "unused")
            });
        var snapshot = typeof(ChatAlerts).GetMethod("DeliveryDevices",
            System.Reflection.BindingFlags.NonPublic | System.Reflection.BindingFlags.Static)
            .CreateDelegate<Func<Doc, bool, bool, Doc>>();
        string Digest(string value) => Convert.ToHexStringLower(
            System.Security.Cryptography.SHA256.HashData(System.Text.Encoding.UTF8.GetBytes(value)));
        Assert.AreEqual(new Doc("0", Digest("hms:one")), snapshot(parent, false, true));
        Assert.AreEqual(new Doc(), snapshot(parent, false, false));
        users.Rows.Add(parent);
        deployment.Rows[0]["firebase"] = new Doc("active", true);
        await ChatAlerts.Notify(ctx, "room", rooms, frame);
        Assert.IsFalse(inserted[^1]["firebaseDeliveryRequested"].AsBoolean);
        ctx.Request.Headers.Remove("X-App-Session-Kind");
        deployment.Rows[0]["firebase"] = new Doc("active", "false");
        await ChatAlerts.Notify(ctx, "room", rooms, frame);
        Assert.IsFalse(inserted[^1]["firebaseDeliveryRequested"].AsBoolean);
        deployment.Rows[0]["firebase"] = new Doc("active", true);
        foreach (var audience in new[] { rooms, new List<Doc> { new Doc("ownerUserId", "parent") } })
        {
            await ChatAlerts.Notify(ctx, "room", audience, frame);
            Assert.IsTrue(inserted[^1]["firebaseDeliveryRequested"].AsBoolean);
            Assert.AreEqual(new Doc("parent", new Doc("web", Digest("two"))), inserted[^1].Object("firebaseDevices"));
        }
        // The invite must snapshot both settings and registrations from its transaction.
        deployment.Rows.Clear();
        deployment.TransactionRows = [new Doc("branding", new Doc("productName", "Scoped"))
            .Add("firebase", new Doc("active", true))];
        users.TransactionRows = [parent];
        users.Rows.Clear();
        using var session = await ((IMongoDatabase)ctx.Items[typeof(Clients)]).Client.StartSessionAsync();
        await notifyAccess(ctx, session, invite, "me", parent);
        Assert.AreEqual("Scoped", inserted[^1].Text("title"));
        Assert.AreEqual(new Doc("parent", new Doc("web", Digest("two"))), inserted[^1].Object("firebaseDevices"));
        users.Rows.AddRange([parent, new Doc("userId", "b"), new Doc("userId", "c")]);
        await ChatAlerts.Notify(ctx, "room", [new Doc("ownerUserId", "parent")], frame);
        inbox.Bulk = batch => Assert.AreEqual(3, batch.Count());
        users.Update = (filter, update) => new UpdateResult.Acknowledged(3, 3, null);
        await ChatAlerts.Notify(ctx, "room", [new Doc("ownerUserId", "parent")
            .Add("memberIds", new BsonArray { "b", "c" })], frame);
        Assert.AreEqual("multicast", inserted[^1].Text("deliveryStrategy"));
        outbox.Insert = _ => throw new MongoException("offline");
        await Assert.ThrowsAsync<MongoException>(() => ChatAlerts.Notify(ctx, "room", [new Doc("ownerUserId", "parent")], frame));
    }
}
