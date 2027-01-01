using System.Text.Json;
using Microsoft.VisualStudio.TestTools.UnitTesting;
using MongoDB.Bson;
using Doc = MongoDB.Bson.BsonDocument;

namespace MyScoutee.Tests;

[TestClass]
public sealed class ChatStreamTest
{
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
