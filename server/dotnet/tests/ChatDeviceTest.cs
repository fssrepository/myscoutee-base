using System.IO;
using System.Linq;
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
public sealed class ChatDeviceTest
{
    readonly MongoRead.Script users = new("users");
    readonly Doc owner = new("userId", "b");
    static readonly Doc Phone = new Doc("deviceId", "phone").Add("firebaseToken", "one");
    static readonly Doc Other = new Doc("deviceId", "second").Add("huaweiToken", "two");
    static readonly string Limit = string.Concat(Enumerable.Repeat("😀", 4094));
    static Doc User(params BsonValue[] rows) => new Doc("_id", 42).Add("devices", new BsonArray(rows));

    async Task<int> Send(WebApplication app, object payload, string method = "POST", string query = "", bool chunked = false)
    {
        try
        {
            var ctx = await users.Request(app, method, "/activities/chats/devices", query, owner, ctx =>
            {
                var body = Encoding.UTF8.GetBytes(payload as string ?? JsonSerializer.Serialize(payload));
                ctx.Request.Body = new MemoryStream(body);
                if (chunked) ctx.Request.Headers.TransferEncoding = "chunked";
                else ctx.Request.ContentLength = body.Length;
            });
            return ctx.Response.StatusCode;
        }
        catch (BadHttpRequestException error) { return error.StatusCode; }
    }

    [TestMethod]
    public async Task ValidateTypedDestinationsAndOwnerBeforeAccountReads()
    {
        await using var app = WebApplication.CreateSlimBuilder().Build();
        app.MapDevices();
        foreach (var input in new object[] {
            "", "{} {}", "[]", "1", new { deviceId = 7 }, new { notificationsEnabled = "false" },
            new { firebaseToken = "one", huaweiToken = "two" }, new { firebaseToken = "ios:x" },
            new { firebaseToken = "hms:x" }, new { huaweiToken = "two" },
            new { platform = "huawei-native", firebaseToken = "one" },
            new { platform = "ios-native", firebaseToken = Limit + "x" },
            new { platform = "huawei-native", huaweiToken = Limit + "x" }
        }) Assert.AreEqual(400, await Send(app, input), input.ToString());
        foreach (var empty in new[] { "{}", "null", """{"deviceId":" "}""" })
            Assert.AreEqual(200, await Send(app, empty));
        Assert.AreEqual(200, await Send(app, "", "DELETE", "?huaweiToken=two"));
        owner.Clear();
        Assert.AreEqual(200, await Send(app, new { deviceId = "phone" }));
        Assert.AreEqual(0, users.Finds);
    }

    [TestMethod]
    public async Task RetryAgainstTheNewListAndKeepTheOtherProvider()
    {
        await using var app = WebApplication.CreateSlimBuilder().Build();
        app.MapDevices();
        var current = User(BsonNull.Value, Other, Phone);
        var writes = 0;
        Doc match = null, update = null;
        users.Rows = [User(Phone)];
        users.Update = (filter, change) =>
        {
            match = filter;
            update = change;
            users.Rows = [current];
            return new UpdateResult.Acknowledged(++writes == 1 ? 0 : 1, 0, null);
        };
        Assert.AreEqual(200, await Send(app, new { deviceId = " phone ", firebaseToken = " two ",
            userId = "other", platform = " ios-native ", notificationsEnabled = false }));
        Assert.AreEqual(2, users.Finds);
        Assert.AreEqual(new Doc("userId", "b"), users.Filter);
        Assert.AreEqual(current, match);
        var rows = update["$set"]["devices"].AsBsonArray;
        var ts = rows[2]["lastSeenAtIso"].AsString;
        Assert.IsFalse(string.IsNullOrEmpty(ts));
        Assert.AreEqual(new Doc("$set", new Doc("devices", new BsonArray { BsonNull.Value, Other, new Doc {
            { "deviceId", "phone" }, { "platform", "ios-native" }, { "firebaseToken", "two" },
            { "notificationsEnabled", false }, { "lastRegisteredAtIso", ts }, { "lastSeenAtIso", ts }
        }})), update);
        Assert.AreEqual(200, await Send(app, new { platform = "huawei-native", huaweiToken = " two " }));
        rows = update["$set"]["devices"].AsBsonArray;
        Assert.AreEqual(3, rows.Count);
        Assert.AreEqual(Bootstrap.NameUuid("hms:two"), rows[1]["deviceId"].AsString);
        Assert.IsTrue(rows[1]["notificationsEnabled"].AsBoolean);
        Assert.AreEqual("two", rows[1]["huaweiToken"].AsString);
        users.Rows = [new Doc("_id", 42)];
        Assert.AreEqual(200, await Send(app, new { platform = "ios-native", firebaseToken = Limit }));
        Assert.IsTrue(match["devices"].IsBsonNull);
        Assert.AreEqual(Limit, update["$set"]["devices"][0]["firebaseToken"].AsString);
    }

    [TestMethod]
    public async Task LateOptOutRechecksTheTokenAndPrefersTheBody()
    {
        await using var app = WebApplication.CreateSlimBuilder().Build();
        app.MapDevices();
        const string query = "?deviceId=phone&firebaseToken=one";
        var writes = 0;
        BsonArray retained = null;
        users.Rows = [User(Phone, Other)];
        users.Update = (_, change) =>
        {
            retained = change["$set"]["devices"].AsBsonArray;
            users.Rows = [User(new Doc("deviceId", "phone").Add("firebaseToken", "new"))];
            return new UpdateResult.Acknowledged(++writes == 1 ? 0 : 1, 0, null);
        };
        Assert.AreEqual(200, await Send(app, "", "DELETE", query));
        Assert.AreEqual(1, writes);
        Assert.AreEqual(new BsonArray { Other }, retained);
        users.Rows = [User(Phone, Other)];
        Assert.AreEqual(200, await Send(app, new { huaweiToken = "two" }, "DELETE", query, true));
        Assert.AreEqual(new BsonArray { Phone }, retained);
        users.Rows = [User(BsonNull.Value, Phone)];
        Assert.AreEqual(200, await Send(app, new { deviceId = "phone" }, "DELETE"));
        Assert.AreEqual(0, retained.Count);
    }

    [TestMethod]
    public async Task LateProviderRejectionOnlyRemovesTheOriginalDeliveryAddress()
    {
        var absent = new Doc("$in", new BsonArray { BsonNull.Value, "" });
        var firebase = new Doc("deviceId", "phone").Add("firebaseToken", "x").Add("huaweiToken", absent);
        foreach (var (address, match) in new[] {
            ("ios:x", new Doc(firebase).Add("platform", "ios-native")),
            ("x", new Doc(firebase).Add("platform", new Doc("$ne", "ios-native"))),
            ("hms:x", new Doc("deviceId", "phone").Add("huaweiToken", "x").Add("firebaseToken", absent))
        })
        {
            var written = false;
            users.Update = (filter, change) =>
            {
                Assert.AreEqual(new Doc("userId", "b"), filter);
                Assert.AreEqual(new Doc("$pull", new Doc("devices", match)), change);
                written = true;
                return new UpdateResult.Acknowledged(1, 0, null);
            };
            await Devices.RemoveRejectedDevice(users.Database(), "b", "phone", address);
            Assert.IsTrue(written);
        }
    }

    [TestMethod]
    public async Task MissingAccountsAndStorageErrors()
    {
        await using var app = WebApplication.CreateSlimBuilder().Build();
        app.MapDevices();
        var request = new { deviceId = "phone" };
        Assert.AreEqual(200, await Send(app, request));
        users.Rows = [User(new Doc("firebaseToken", "f").Add("huaweiToken", "h"))];
        Assert.AreEqual(503, await Send(app, request));
        users.Rows = [User()];
        users.Update = (_, _) => throw new MongoException("write");
        Assert.AreEqual(503, await Send(app, request));
        users.Failure = "find";
        Assert.AreEqual(503, await Send(app, request, "DELETE"));
    }
}
