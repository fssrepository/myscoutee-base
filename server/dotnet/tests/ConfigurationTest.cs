using System.Collections.Generic;
using System.Text.Json;
using Microsoft.AspNetCore.Http;
using Microsoft.VisualStudio.TestTools.UnitTesting;
using MongoDB.Bson;

namespace MyScoutee.Tests;

[TestClass]
public sealed class ConfigurationTest
{
    [TestMethod]
    public void DeploymentLandingEntry()
    {
        static JsonElement Read(string raw, BsonDocument doc)
        {
            var ctx = new DefaultHttpContext();
            if (raw != null) ctx.Request.Headers["X-MyScoutee-Landing"] = raw;
            var brand = new Dictionary<string, object> { ["productName"] = "Sample" };
            var result = Deployment.PublicResponse(ctx, doc, brand);
            Assert.AreEqual("no-store", ctx.Response.Headers.CacheControl.ToString());
            Assert.AreEqual("User-Agent", ctx.Response.Headers.Vary.ToString());
            Assert.AreEqual(200, ctx.Response.StatusCode);
            return JsonSerializer.SerializeToElement(((IValueHttpResult)result).Value);
        }

        Assert.AreEqual("""{"productName":"Sample"}""", Read(null, new()).GetRawText());
        var stored = new BsonDocument("interfaceModeSwitchEnabled", false);
        foreach (var header in new[] {
            "", "{", "null", "{}",
            """{"defaultWorkspaceType":"work","availableWorkspaceTypes":["dating"]}""",
            """{"defaultWorkspaceType":"work","availableWorkspaceTypes":["work",1]}""",
            """{"defaultWorkspaceType":1,"availableWorkspaceTypes":["work"]}""",
            """{"defaultWorkspaceType":"work","availableWorkspaceTypes":"work"}"""
        })
        {
            var body = Read(header, stored);
            Assert.AreEqual(2, body.GetPropertyCount());
            Assert.IsFalse(body.GetProperty("interfaceModeSwitchEnabled").GetBoolean());
            Assert.AreEqual("Sample", body.GetProperty("productName").GetString());
        }
        var selected = Read("""
            {"defaultWorkspaceType":"work","availableWorkspaceTypes":["work","dating"],"apps":{"private":{}},"interfaceModeSwitchEnabled":true}
            """, stored);
        Assert.AreEqual(4, selected.GetPropertyCount());
        Assert.IsFalse(selected.GetProperty("interfaceModeSwitchEnabled").GetBoolean());
        Assert.AreEqual("work", selected.GetProperty("defaultWorkspaceType").GetString());
        Assert.AreEqual("""["work","dating"]""", selected.GetProperty("availableWorkspaceTypes").GetRawText());
    }
}
