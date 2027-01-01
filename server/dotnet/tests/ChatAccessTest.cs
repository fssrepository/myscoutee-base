using System;
using System.Linq;
using System.Reflection;
using Microsoft.AspNetCore.Http;
using Microsoft.VisualStudio.TestTools.UnitTesting;
using MongoDB.Bson;
using Doc = MongoDB.Bson.BsonDocument;

namespace MyScoutee.Tests;

[TestClass]
public sealed class ChatAccessTest
{
    static readonly Func<Doc, string, Doc, string, Doc> Decide = typeof(ChatAccess)
        .GetMethod("Decision", BindingFlags.Static | BindingFlags.NonPublic)
        .CreateDelegate<Func<Doc, string, Doc, string, Doc>>();

    static Doc Pending() => new()
    {
        { "status", "pending" }, { "requestedBy", "peer" }, { "message", "Hello" },
        { "requestedAtIso", "earlier" }, { "version", 3L }
    };

    static void Rejects(int code, Doc row, string action, long? version = 3, string group = "", string message = "")
    {
        var command = new Doc { { "action", action }, { "message", message } };
        if (version.HasValue) command["version"] = version.Value;
        try
        {
            Decide(row, "me", command, group);
            Assert.Fail("Unexpected decision for " + action);
        }
        catch (BadHttpRequestException error) { Assert.AreEqual(code, error.StatusCode); }
    }

    [TestMethod]
    public void DirectRequestLengthAndRetries()
    {
        foreach (var message in new[] { new string('á', 160), string.Concat(Enumerable.Repeat("🌍", 80)) })
        {
            var command = new Doc { { "action", " request " }, { "message", " " + message + " " } };
            var result = Decide(null, "me", command, "");
            Assert.AreEqual("pending", result["status"].AsString);
            Assert.AreEqual("me", result["requestedBy"].AsString);
            Assert.AreEqual(message, result["message"].AsString);
            Assert.IsTrue(result.Contains("requestedAtIso"));
            Rejects(400, null, "request", message: message + "a");
        }
        var request = new Doc("action", "request");
        foreach (var status in new[] { "rejected", "archived" })
            Assert.IsFalse(Decide(new Doc("status", status), "me", request, "").Contains("message"));
        foreach (var status in new[] { "pending", "approved" })
            Assert.IsNull(Decide(new Doc("status", status), "me", request, ""));
    }

    [TestMethod]
    public void DecisionsPreserveTheRequestAndIgnoreDuplicates()
    {
        foreach (var (action, status) in new[] { ("approve", "approved"), ("reject", "rejected") })
        {
            var row = Pending().Add("groupChatId", "room");
            var command = new Doc { { "action", action }, { "version", 3 } };
            var result = Decide(row, "me", command, "room");
            Assert.AreEqual(status, result["status"].AsString);
            Assert.IsTrue(result.Contains("decidedAtIso"));
            Assert.AreEqual("pending", row["status"].AsString);
            Assert.IsNull(Decide(result, "me", command, "room"));
            result.Remove("decidedAtIso");
            result["status"] = "pending";
            Assert.AreEqual(row, result);
        }
    }

    [TestMethod]
    public void RejectsInvalidTargetsAndOutdatedDecisions()
    {
        var invitation = Pending().Add("eventId", "event");
        Rejects(400, invitation, "request", group: "room");
        Rejects(409, invitation, "approve");
        Rejects(400, null, "invalid");
        Rejects(403, null, "approve");
        Rejects(403, Pending().Set("requestedBy", "me"), "reject");
        Rejects(403, Pending(), "approve", group: "room");
        Rejects(409, Pending().Set("status", "archived"), "approve");
        Rejects(409, Pending().Set("version", BsonNull.Value), "approve");
        Rejects(409, Pending(), "approve", version: null);
        Rejects(409, Pending(), "approve", version: 2);
    }
}
