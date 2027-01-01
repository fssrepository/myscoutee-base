using System.Threading.Tasks;
using System.IO;
using Microsoft.Extensions.DependencyInjection;
using Microsoft.AspNetCore.Builder;
using System.Text.Json;
using Microsoft.AspNetCore.Http;
using Microsoft.VisualStudio.TestTools.UnitTesting;
using MongoDB.Bson;
using MongoDB.Driver;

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

    [TestMethod]
    public async Task ValidatesPublicDeployment()
    {
        await using var app = WebApplication.CreateSlimBuilder().Build();
        app.MapConfiguration();
        async Task<JsonElement> Read(BsonDocument row)
        {
            var mock = new MongoRead.Script("deploymentConfigurations") { Rows = [row] };
            var ctx = await mock.Get(app, "/deployment/configuration");
            Assert.AreEqual(200, ctx.Response.StatusCode);
            return await JsonSerializer.DeserializeAsync<JsonElement>(ctx.Response.Body);
        }
        async Task Reject(BsonDocument row)
        {
            try
            {
                await Read(row);
                Assert.Fail($"Unexpected success for {row}");
            }
            catch (BadHttpRequestException error) { Assert.AreEqual(503, error.StatusCode); }
        }
        var link = BsonDocument.Parse("""{"provider":"Site","label":"Visit","url":"https://site.test","secret":"private"}""");
        const string email = "privacy@example.org";
        foreach (var version in new[] { "1.6.0", "1.6.1", "1.6.2", "1.6.10", "1.10.0" })
        {
            var row = Configuration();
            row["schemaVersion"] = version;
            row["socialLinks"] = new BsonArray { link };
            row["privacyContact"] = new BsonDocument { { "dataControllerName", "Example" }, { "privacyContactEmail", email } };
            var view = await Read(row);
            var first = view.GetProperty("socialLinks")[0];
            Assert.AreEqual("site", first.GetProperty("provider").GetString());
            Assert.AreEqual(JsonValueKind.Null, first.GetProperty("handle").ValueKind);
            Assert.IsFalse(first.TryGetProperty("secret", out _));
            Assert.IsTrue(view.GetProperty("privacyContact").GetProperty("configured").GetBoolean());
        }
        foreach (var version in new BsonValue[] { BsonNull.Value, 5, "", "1.5.2", "1.6", "1.6.01", "1.6.3-invalid", "1.6.3+build", "2.0.0" })
        {
            var row = Configuration();
            row["schemaVersion"] = version;
            await Reject(row);
        }
        foreach (var key in new[] { "version", "branding", "privacyContact", "integration", "socialLinks", "firebase" })
        {
            var row = Configuration();
            row[key] = BsonNull.Value;
            await Reject(row);
        }
        foreach (var (group, key, value) in new (string, string, BsonValue)[] {
            ("branding", "productName", ""), ("branding", "homeLabel", " "), ("branding", "logoUrl", BsonNull.Value),
            ("branding", "revision", BsonNull.Value), ("branding", "revision", "invalid"), ("branding", "revision", -1), ("branding", "logoCharacterIndex", -2),
            ("branding", "logoCharacterIndex", 6), ("firebase", "projectId", BsonNull.Value), ("firebase", "revision", -1)
        })
        {
            var row = Configuration();
            row[group][key] = value;
            await Reject(row);
        }
        foreach (var (owner, mail) in new[] {
            ("Example", ""), ("", email), ("Example", "PRIVACY@example.org"), ("Example", "invalid"),
            ("Example ", email), ("Example", " " + email), ("A\nB", email), (new string('x', 161), email),
            ("Example", new string('x', 255) + "@example.org")
        })
        {
            var row = Configuration();
            row["privacyContact"] = new BsonDocument { { "dataControllerName", owner }, { "privacyContactEmail", mail } };
            await Reject(row);
        }
        foreach (var (key, value) in new[] {
            ("provider", "site"), ("provider", "bad name"), ("url", "https://site.test"), ("url", "http://other.test"),
            ("provider", ".site"), ("url", "https://@other.test"),
            ("url", "https://:password@other.test"), ("url", "https://other.test\\page"),
            ("url", "https://other.test/a b"), ("url", "https://user@other.test"), ("url", "https:///a"), ("url", "%zz"), ("label", " "),
            ("icon", "embedded\nnewline"), ("handle", new string('x', 81))
        })
        {
            var row = Configuration();
            var other = BsonDocument.Parse("""{"provider":"other","label":"Another","url":"https://other.test"}""");
            other[key] = value;
            row["socialLinks"] = new BsonArray { link, other };
            await Reject(row);
        }
    }

    [TestMethod]
    public async Task OperatorPermissionsAndValidationBeforeWrite()
    {
        const string path = "/operator/configuration";
        var builder = WebApplication.CreateSlimBuilder();
        using var catalog = new Catalog(null);
        builder.Services.AddSingleton(catalog);
        await using var app = builder.Build();
        app.MapConfiguration();
        var row = Configuration();
        var mock = new MongoRead.Script("deploymentConfigurations") { Rows = [row] };
        try
        {
            await mock.Get(app, path, actor: new BsonDocument("operator", false));
            Assert.Fail("Operator access required");
        }
        catch (BadHttpRequestException error) { Assert.AreEqual(403, error.StatusCode); }
        Assert.AreEqual(0, mock.Finds);
        var actor = new BsonDocument("operator", true);
        var response = await mock.Get(app, path, actor: actor, prepare: ctx =>
            catalog.SetSettings(ctx.Db(), new BsonDocument("adminEmails", new BsonArray { "admin@example.org" })));
        var result = await JsonSerializer.DeserializeAsync<JsonElement>(response.Response.Body);
        Assert.AreEqual("AVAILABLE", result.GetProperty("capability").GetString());
        Assert.AreEqual("admin@example.org", result.GetProperty("adminEmails")[0].GetString());
        var link = new { provider = "Site", label = "Visit", url = "https://site.test" };
        foreach (var duplicate in new[] { true, false })
        {
            var body = JsonSerializer.SerializeToUtf8Bytes(new {
                adminEmails = System.Array.Empty<string>(), branding = new { productName = "New", logoUrl = "" },
                socialLinks = new[] { link, link with { url = duplicate ? "https://other.test" : link.url } },
                privacyContact = new { dataControllerName = "Example",
                    privacyContactEmail = duplicate ? "privacy@example.org" : new string('é', 122) + "@example.org" }
            });
            try
            {
                await mock.Request(app, "PUT", path, actor: actor, prepare: ctx => ctx.Request.Body = new MemoryStream(body));
                Assert.Fail("Invalid operator update was accepted");
            }
            catch (BadHttpRequestException error) { Assert.AreEqual(400, error.StatusCode); }
            Assert.AreEqual("Sample", row["branding"]["productName"].AsString);
        }
    }

    [TestMethod, DoNotParallelize]
    public async Task ActiveFirebaseChecksBothCredentialsAndReturnsOnlyPublicFields()
    {
        const string variable = "OPERATOR_CONFIGURATION_MASTER_KEY_PATH";
        const string path = "/deployment/configuration/firebase-config";
        var previous = System.Environment.GetEnvironmentVariable(variable);
        var key = Path.GetTempFileName();
        try
        {
            await File.WriteAllTextAsync(key, new string('a', 64));
            System.Environment.SetEnvironmentVariable(variable, key);
            await using var app = WebApplication.CreateSlimBuilder().Build();
            app.MapConfiguration();
            var row = Configuration();
            var auth = Credentials.Seal("firebase-authentication-credential", "mock-auth");
            var messaging = Credentials.Seal("firebase-messaging-credential", "mock-messaging");
            var firebase = BsonDocument.Parse("""
                {"active":true,"projectId":"test","publicClient":{"apiKey":"key","authDomain":"test.invalid",
                "messagingSenderId":"id","appId":"app","vapidKey":"key"}}
                """);
            row["firebase"] = firebase;
            firebase["revision"] = firebase["messagingTestedRevision"] = 1L;
            firebase["authenticationTestedRevision"] = 0;
            firebase["authenticationCredentialEnvelope"] = auth;
            firebase["messagingCredentialEnvelope"] = messaging;
            var mock = new MongoRead.Script("deploymentConfigurations") { Rows = [row] };
            async Task Unavailable()
            {
                try
                {
                    await mock.Get(app, path);
                    Assert.Fail("Unverified credentials accepted");
                }
                catch (BadHttpRequestException error) { Assert.AreEqual(503, error.StatusCode); }
            }
            await Unavailable();
            firebase["authenticationTestedRevision"] = 1;
            var ctx = await mock.Get(app, path);
            Assert.AreEqual(200, ctx.Response.StatusCode);
            Assert.AreEqual("no-store", ctx.Response.Headers.CacheControl.ToString());
            var result = await JsonSerializer.DeserializeAsync<JsonElement>(ctx.Response.Body);
            Assert.AreEqual(9, result.GetPropertyCount());
            Assert.AreEqual("test", result.GetProperty("projectId").GetString());
            Assert.AreEqual(1L, result.GetProperty("revision").GetInt64());
            Assert.IsFalse(result.TryGetProperty("messagingCredentialEnvelope", out _));
            Assert.IsFalse(result.TryGetProperty("authenticationCredentialEnvelope", out _));
            firebase["messagingCredentialEnvelope"] = auth;
            await Unavailable();
        }
        finally
        {
            System.Environment.SetEnvironmentVariable(variable, previous);
            File.Delete(key);
        }
    }

    [TestMethod]
    public async Task OperatorSaveChecksVersionBeforeUpdatingSettings()
    {
        var builder = WebApplication.CreateSlimBuilder();
        using var catalog = new Catalog(null);
        builder.Services.AddSingleton(catalog);
        await using var app = builder.Build();
        app.MapConfiguration();
        var body = JsonSerializer.SerializeToUtf8Bytes(new {
            adminEmails = new[] { "Admin@example.org", "admin@example.org" },
            socialLinks = System.Array.Empty<string>(),
            branding = new { productName = "New project", logoUrl = "assets/logo/heart.webp" },
            privacyContact = new { dataControllerName = "Example", privacyContactEmail = "Privacy@example.org" },
            integration = new { publicBaseUrl = "https://example.org/api/integrations/v1/" }
        });
        foreach (var status in new[] { 409, 500, 503, 200 })
        {
            var row = Configuration();
            row["_id"] = "deployment-configuration";
            row["firebase"]["authenticationCredentialEnvelope"] = new BsonDocument("ciphertext", "private fixture");
            var deployment = new MongoRead.Script("deploymentConfigurations") { Rows = [row] };
            var writes = 0;
            var settings = 0;
            deployment.Update = (query, change) =>
            {
                writes++;
                Assert.AreEqual(new BsonDocument { { "_id", "deployment-configuration" }, { "version", 1 } }, query);
                Assert.AreEqual(1, change["$inc"]["version"].AsInt32);
                Assert.AreEqual(1L, change["$set"]["branding"]["revision"].AsInt64);
                Assert.IsFalse(change["$set"].AsBsonDocument.Contains("firebase"));
                if (status == 500) throw new MongoException("write failed");
                return new UpdateResult.Acknowledged(status == 409 ? 0 : 1, 0, null);
            };
            deployment.Related = new MongoRead.Script("appSettings") {
                FindAndUpdate = (query, change, options) =>
                {
                    settings++;
                    Assert.AreEqual(1, writes);
                    Assert.AreEqual(new BsonDocument("settingsKey", "global"), query);
                    Assert.AreEqual(ReturnDocument.After, options.ReturnDocument);
                    Assert.IsTrue(change["$set"]["adminAccessEnabled"].AsBoolean);
                    Assert.AreEqual(new BsonArray { "admin@example.org" }, change["$set"]["adminEmails"].AsBsonArray);
                    return status == 503 ? null : change["$set"].AsBsonDocument;
                }
            };
            try
            {
                var ctx = await deployment.Request(app, "PUT", "/operator/configuration",
                    actor: new BsonDocument("operator", true), prepare: req => req.Request.Body = new MemoryStream(body));
                Assert.AreEqual(200, status);
                var view = await JsonSerializer.DeserializeAsync<JsonElement>(ctx.Response.Body);
                Assert.IsFalse(view.GetRawText().Contains("private fixture"));
                Assert.IsFalse(view.GetRawText().Contains("ciphertext"));
                Assert.AreEqual("admin@example.org", view.GetProperty("adminEmails")[0].GetString());
                Assert.AreEqual("privacy@example.org", view.GetProperty("privacyContact").GetProperty("privacyContactEmail").GetString());
                Assert.AreEqual("https://example.org/api/integrations/v1", view.GetProperty("integration").GetProperty("publicBaseUrl").GetString());
            }
            catch (BadHttpRequestException error) { Assert.AreEqual(status, error.StatusCode); }
            catch (MongoException error) when (status == 500) { Assert.AreEqual("write failed", error.Message); }
            Assert.AreEqual(1, writes);
            Assert.AreEqual(status is 409 or 500 ? 0 : 1, settings);
        }
    }
}
