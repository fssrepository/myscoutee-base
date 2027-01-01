using System;
using System.Collections.Generic;
using System.Linq;
using System.Threading.Tasks;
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
        inbox.Bulk = batch =>
        {
            var change = (UpdateOneModel<Doc>)batch.Single();
            var update = change.Update.Render(inbox.Render);
            Assert.AreEqual("parent", update["$setOnInsert"]["recipientUserId"].AsString);
        };
        using var services = ChatStreamTest.RecordingRedis([]);
        var ctx = new DefaultHttpContext { RequestServices = services };
        ctx.Items[typeof(Clients)] = deployment.Database();
        ctx.Request.Headers["X-App-Session-Kind"] = "demo";
        List<Doc> rooms = [new Doc("ownerUserId", "me").Add("memberIds",
            new BsonArray { " offline ", "offline", "p", "other", "blocked", BsonNull.Value, "" })];
        var frame = new Dictionary<string, object> { ["senderId"] = "me", ["id"] = "m 1" };
        foreach (var uid in new[] { "me", "p", "blocked", "other" })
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
            await ChatAlerts.Notify(ctx, "room +", rooms, frame);
            var row = inserted[^1];
            Assert.AreEqual("parent", row["recipientUserIds"].AsBsonArray.Single().AsString);
            Assert.AreEqual(name == "" ? "Chat" : "Ada", row.Text("title"));
            Assert.AreEqual(body, row.Text("body"));
            Assert.AreEqual(text, row["payload"]["text"].AsString);
            Assert.AreEqual(time == stamp ? "1767225600000" : "", row.Object("payload").Text("timestampMillis"));
            Assert.AreEqual(time == stamp ? "icon" : "logo", row.Text("iconUrl"));
            Assert.AreEqual("/game?chatId=room+%2B&messageId=m+1", row.Text("clickUrl"));
        }
        Assert.AreEqual(6, inserted.Count);
        outbox.Insert = _ => throw new MongoException("offline");
        await Assert.ThrowsAsync<MongoException>(() => ChatAlerts.Notify(ctx, "room", rooms, frame));
    }
}
