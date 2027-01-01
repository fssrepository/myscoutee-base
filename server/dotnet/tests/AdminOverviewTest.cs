using System.Text.Json;
using System.Threading.Tasks;
using Microsoft.AspNetCore.Builder;
using Microsoft.AspNetCore.Http;
using Microsoft.Extensions.DependencyInjection;
using Microsoft.VisualStudio.TestTools.UnitTesting;
using MongoDB.Bson;
using Doc = MongoDB.Bson.BsonDocument;

namespace MyScoutee.Tests;

[TestClass]
public sealed class AdminOverviewTest
{
    const string Admin = "/admin-client/v1/overview";
    const string Role = "/integrations/v1/query/admin/overview";
    readonly MongoRead.Script chats = new("chats") { Rows = [new Doc("dateIso", "recent")] };
    readonly MongoRead.Script users = new("users");
    readonly MongoRead.Script tokens = new("integrationTokens");
    readonly Doc user = new()
    {
        { "userId", "owner" }, { "hostTier", "Admin" }, { "email", "Admin@example.test" },
        { "activities", new Doc("adminJobs", 3).Add("chat", new Doc("all", 9)) }
    };
    BsonValue scope;

    WebApplication Create()
    {
        users.Rows = [user];
        users.Related = chats;
        tokens.Related = users;
        tokens.FindAndUpdate = (match, change, options) =>
        {
            scope = match["scope"];
            return new Doc("_id", "key").Add("ownerUserId", "owner");
        };
        var builder = WebApplication.CreateSlimBuilder();
        builder.Services.AddSingleton(new Catalog(null));
        var app = builder.Build();
        app.MapClients();
        return app;
    }

    async Task<JsonElement> Get(WebApplication app, string path, int status = 200, string auth = "Bearer msc_fixture")
    {
        try
        {
            var response = await tokens.Get(app, path, prepare: ctx =>
            {
                ctx.Request.Headers.Authorization = auth;
                ctx.Request.Headers["X-MyScoutee-Client-Id"] = "aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee";
                app.Services.GetRequiredService<Catalog>().SetSettings(ctx.Db(),
                    new Doc("adminAccessEnabled", true).Add("adminEmails", new BsonArray { "admin@example.test" }));
            });
            Assert.AreEqual(status, response.Response.StatusCode);
            return await JsonSerializer.DeserializeAsync<JsonElement>(response.Response.Body);
        }
        catch (BadHttpRequestException error)
        {
            Assert.AreEqual(status, error.StatusCode);
            return default;
        }
    }

    [TestMethod]
    public async Task AdminAndRoleOnlyReadTheNewestIncomingUnreadRevision()
    {
        await using var app = Create();
        var result = await Get(app, Admin);
        Assert.AreEqual("admin-client", scope.AsString);
        Assert.AreEqual(new Doc("userId", "owner"), users.Filter);
        Assert.AreEqual(new Doc("ownerUserId", "owner").Add("unread", new Doc("$gt", 0))
            .Add("lastSenderId", new Doc("$ne", "owner")), chats.Filter);
        Assert.AreEqual(new Doc("dateIso", -1), chats.Options.Sort.Render(chats.Render));
        Assert.AreEqual(new Doc("dateIso", 1), chats.Options.Projection.Render(chats.Render).Document);
        Assert.AreEqual(JsonSerializer.Serialize(new { attention = new { unreadMessages = 9, unreadVersion = "recent", failedJobs = 3 } }), result.GetRawText());
        user["integrationAccess"] = new Doc("clients", new Doc("key", "READ"));
        user["activities"] = new Doc("chat", new Doc("all", -2)).Add("adminJobs", true);
        chats.Rows.Clear();
        var empty = await Get(app, Role);
        Assert.AreEqual(new Doc("$in", new BsonArray { BsonNull.Value, "", "integration" }), scope.AsBsonDocument);
        Assert.AreEqual(JsonSerializer.Serialize(new { attention = new { unreadMessages = 0, unreadVersion = "", failedJobs = 0 } }), empty.GetRawText());
        chats.Rows = [new Doc("dateIso", 4)];
        await Get(app, Role, 503);
        chats.Failure = "find";
        await Get(app, Admin, 503);
    }

    [TestMethod]
    public async Task DeniedTokensNeverReadChats()
    {
        await using var app = Create();
        foreach (var header in new[] { "", "Bearer mca_fixture", "Bearer invalid" })
            await Get(app, Admin, 401, header);
        await Get(app, Role, 403);
        foreach (var access in new BsonValue[] { 42, new BsonArray(), new Doc("mcp", false), new Doc("clients", false),
            new Doc("clients", new BsonArray()), new Doc("clients", new Doc("key", 1)), new Doc("clients", new Doc("key", "blocked")) })
        {
            user["integrationAccess"] = access;
            await Get(app, Admin, 403);
        }
        user["integrationAccess"] = new Doc("clients", new Doc("key", "full"));
        foreach (var field in new[] { "workspaceGroupId", "accountUserId" })
        {
            user[field] = "parent";
            await Get(app, Role, 403);
            user.Remove(field);
        }
        user["hostTier"] = "member";
        user["admin"] = true;
        await Get(app, Role, 403);
        user["hostTier"] = "Admin";
        user["status"] = "B";
        await Get(app, Admin, 403);
        await Get(app, Role, 401);
        users.Rows.Clear();
        await Get(app, Admin, 403);
        await Get(app, Role, 401);
        Assert.AreEqual(0, chats.Finds);
    }
}
