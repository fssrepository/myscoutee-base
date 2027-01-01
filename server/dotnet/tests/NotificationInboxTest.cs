using System.IO;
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
public sealed class NotificationInboxTest
{
    readonly MongoRead.Script users = new("users");
    readonly Doc owner = new("userId", "owner");

    async Task<JsonElement> Request(WebApplication app, string body, string method = "PUT",
        string path = "/notifications/preferences", string query = "?userId=other")
    {
        var ctx = await users.Request(app, method, path, query, owner, ctx =>
        {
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
}
