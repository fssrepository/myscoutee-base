using System.Threading.Tasks;
using Microsoft.AspNetCore.Builder;
using System.Text.Json;
using Microsoft.AspNetCore.Http;
using Microsoft.VisualStudio.TestTools.UnitTesting;
using MongoDB.Bson;

namespace MyScoutee.Tests;

[TestClass]
public sealed class ConfigurationTest
{
    [TestMethod]
    public async Task DeploymentLandingEntry()
    {
        await using var app = WebApplication.CreateSlimBuilder().Build();
        app.MapConfiguration();
        async Task<JsonElement> Read(string raw, BsonDocument doc)
        {
            var row = Configuration();
            row.Merge(doc);
            var mock = new MongoRead.Script("deploymentConfigurations") { Rows = [row] };
            var ctx = await mock.Get(app, "/deployment/configuration", prepare: request => {
                if (raw != null) request.Request.Headers["X-MyScoutee-Landing"] = raw;
            });
            Assert.AreEqual(1, mock.Finds);
            Assert.AreEqual(new BsonDocument("_id", "deployment-configuration"), mock.Filter);
            Assert.AreEqual("no-store", ctx.Response.Headers.CacheControl.ToString());
            Assert.AreEqual("User-Agent", ctx.Response.Headers.Vary.ToString());
            Assert.AreEqual(200, ctx.Response.StatusCode);
            return await JsonSerializer.DeserializeAsync<JsonElement>(ctx.Response.Body);
        }

        var baseline = await Read(null, new());
        Assert.IsFalse(baseline.TryGetProperty("interfaceModeSwitchEnabled", out _));
        Assert.IsFalse(baseline.TryGetProperty("defaultWorkspaceType", out _));
        Assert.IsFalse(baseline.TryGetProperty("availableWorkspaceTypes", out _));
        var stored = new BsonDocument("interfaceModeSwitchEnabled", false);
        foreach (var header in new[] {
            "", "{", "null", "{}",
            """{"defaultWorkspaceType":"work","availableWorkspaceTypes":["dating"]}""",
            """{"defaultWorkspaceType":"work","availableWorkspaceTypes":["work",1]}""",
            """{"defaultWorkspaceType":1,"availableWorkspaceTypes":["work"]}""",
            """{"defaultWorkspaceType":"work","availableWorkspaceTypes":"work"}"""
        })
        {
            var body = await Read(header, stored);
            Assert.AreEqual(baseline.GetPropertyCount() + 1, body.GetPropertyCount());
            Assert.IsFalse(body.GetProperty("interfaceModeSwitchEnabled").GetBoolean());
            Assert.AreEqual("Sample", body.GetProperty("productName").GetString());
        }
        var selected = await Read("""
            {"defaultWorkspaceType":"work","availableWorkspaceTypes":["work","dating"],"apps":{"private":{}},"interfaceModeSwitchEnabled":true}
            """, stored);
        Assert.AreEqual(baseline.GetPropertyCount() + 3, selected.GetPropertyCount());
        Assert.IsFalse(selected.GetProperty("interfaceModeSwitchEnabled").GetBoolean());
        Assert.AreEqual("work", selected.GetProperty("defaultWorkspaceType").GetString());
        Assert.AreEqual("""["work","dating"]""", selected.GetProperty("availableWorkspaceTypes").GetRawText());
    }
    static BsonDocument Configuration() => BsonDocument.Parse("""
        {"schemaVersion":"1.6.2","version":1,"branding":{"productName":"Sample","homeLabel":"Home","revision":0,"logoUrl":""},
         "firebase":{"projectId":""},"socialLinks":[],"integration":{},"privacyContact":{}}
        """);

    [TestMethod]
    public async Task FirebaseNeverCachesAndDemoDoesNotReadMongo()
    {
        await using var app = WebApplication.CreateSlimBuilder().Build();
        app.MapConfiguration();
        const string path = "/deployment/configuration/firebase-config";
        foreach (var mode in new[] { "demo", "inactive", "missing", "failure", "unsupported" })
        {
            var doc = Configuration();
            if (mode == "unsupported") doc["schemaVersion"] = "1.6.3+build";
            var mock = new MongoRead.Script("deploymentConfigurations") {
                Rows = mode == "missing" ? [] : [doc],
                Failure = mode == "failure" ? "find" : null
            };
            DefaultHttpContext ctx = null;
            try
            {
                await mock.Get(app, path, mode == "demo" ? "?sessionKind=demo" : "", prepare: req => ctx = req);
                Assert.IsTrue(mode is "demo" or "inactive");
                Assert.AreEqual(204, ctx.Response.StatusCode);
            }
            catch (BadHttpRequestException error)
            {
                Assert.IsTrue(mode is "missing" or "failure" or "unsupported");
                Assert.AreEqual(503, error.StatusCode);
            }
            Assert.AreEqual(mode == "demo" ? 0 : 1, mock.Finds);
            Assert.AreEqual("no-store", ctx.Response.Headers.CacheControl.ToString());
            Assert.AreEqual("no-cache", ctx.Response.Headers.Pragma.ToString());
            Assert.AreEqual(0L, ctx.Response.Body.Length);
        }
    }
}
