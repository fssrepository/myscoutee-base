using System;
using System.Collections.Generic;
using System.Reflection;
using System.Threading.Tasks;
using Microsoft.AspNetCore.Http;
using Microsoft.VisualStudio.TestTools.UnitTesting;
using MongoDB.Bson;
using MongoDB.Driver;
using Doc = MongoDB.Bson.BsonDocument;

namespace MyScoutee.Tests;

[TestClass]
public sealed class ChatReplyTest
{
    [TestMethod]
    public async Task UnchangedEditsCheckOwnershipAndPreserveStoredEditTime()
    {
        var owner = new Doc("userId", "v").Add("name", "Viewer");
        var message = new Doc {
            { "id", "m" }, { "chatId", "room" }, { "senderAvatar", new Doc("id", "v") },
            { "text", "hello" }, { "editedAtIso", "then" }
        };
        var policy = new MongoRead.Script("accessPolicyDefinitions") {
            Rows = [new Doc("permission", "chat.message.edit").Add("resourceType", "chat").Add("grants", new BsonArray())]
        };
        var messages = new MongoRead.Script("chatMessages") { Rows = [message], Related = policy };
        var users = new MongoRead.Script("users") { Rows = [owner], Related = messages };
        var rooms = new MongoRead.Script("chats") {
            Rows = [new Doc("id", "room").Add("ownerUserId", "v")], Related = users
        };
        var ctx = new DefaultHttpContext();
        ctx.Items[typeof(Clients)] = rooms.Database();
        ctx.Request.QueryString = new QueryString("?userId=%20v%20");
        async Task RejectEdit(string action, string key, string text, int status)
        {
            var error = await Assert.ThrowsAsync<BadHttpRequestException>(() =>
                Messages.Write(ctx, owner, " room ", new Doc("text", text), action, key));
            Assert.AreEqual(status, error.StatusCode);
        }
        await RejectEdit("unknown", "m", "hello", 404);
        await RejectEdit("edit", " ", "hello", 400);
        await RejectEdit("edit", "m", " ", 400);
        Assert.AreEqual(0, messages.Finds);
        var result = await Messages.Write(ctx, owner, " room ", new Doc("text", " hello "), "edit", " m ");
        Assert.AreEqual("hello", result["text"]);
        Assert.AreEqual("then", result["editedAtIso"]);
        Assert.IsFalse(message.Contains("previousText"));
        Assert.AreEqual(new Doc("chatId", "room").Add("id", "m"), messages.Filter);
        Assert.AreEqual("room", policy.Pipeline[2]["$lookup"]["pipeline"][0]["$match"]["resourceId"].AsString);
        message["deletedAtIso"] = "now";
        await RejectEdit("edit", "m", "hello", 400);
        await RejectEdit("attachments", "m", "", 400);
        message["senderAvatar"] = BsonNull.Value;
        await RejectEdit("edit", "m", "hello", 403);
        message["senderAvatar"] = new Doc("id", "other");
        await RejectEdit("edit", "m", "hello", 403);
        messages.Rows = [];
        await RejectEdit("edit", "m", "hello", 404);
    }

    [TestMethod]
    public async Task ChangesRequireTheOriginalRoomVersionAndQuote()
    {
        var identity = new Doc("_id", "key").Add("chatId", "room");
        var blank = new Doc("$in", new BsonArray { BsonNull.Value, "" });
        var change = new Doc("text", "updated");
        foreach (var (extra, expected) in new[] {
            (new Doc("editedAtIso", "").Add("replyTo", BsonNull.Value), new Doc("editedAtIso", blank).Add("deletedAtIso", blank)),
            (new Doc("editedAtIso", "then").Add("deletedAtIso", "now").Add("replyTo", new Doc("text", " quote ")),
                new Doc("editedAtIso", "then").Add("deletedAtIso", "now").Add("replyTo.text", " quote "))
        })
        {
            var message = new Doc(identity.Elements).AddRange(extra.Elements).Add("text", "old");
            foreach (var status in new[] { 409, 503, 200 })
            {
                var script = new MongoRead.Script("chatMessages");
                script.Update = (filter, update) =>
                {
                    Assert.AreEqual(new Doc(identity.Elements).AddRange(expected.Elements), filter);
                    Assert.AreEqual(new Doc("$set", change), update);
                    if (status == 503) throw new MongoException("write");
                    return new UpdateResult.Acknowledged(status == 200 ? 1 : 0, 0, null);
                };
                try
                {
                    await Messages.SaveChange(script.Database().GetCollection<Doc>("chatMessages"), message, change);
                    Assert.AreEqual(200, status);
                }
                catch (Microsoft.AspNetCore.Http.BadHttpRequestException error) { Assert.AreEqual(status, error.StatusCode); }
                Assert.AreEqual(status == 200 ? "updated" : "old", message.Text("text"));
            }
        }
    }

    [TestMethod]
    public async Task PurgeHidesTheSourceBeforeClearingTextAndIdentifiersFromQuotes()
    {
        var script = new MongoRead.Script("chatMessages") { DistinctValues = ["room", "empty"] };
        script.SelectRows = filter => filter.Contains("senderAvatar.id")
            ? [new Doc("_id", "key").Add("chatId", "room").Add("id", "original")]
            : filter.GetValue("chatId", "") == "room"
                ? [new Doc("id", "m").Add("senderAvatar", new Doc("id", " p ")).Add("text", "next").Add("sentAtIso", "later")]
                : [];
        var writes = new List<(Doc Filter, Doc Change)>();
        script.Related = new MongoRead.Script("chats") { DistinctValues = [" room ", "", BsonNull.Value] };
        script.Update = script.Related.Update = (filter, change) => {
            writes.Add((filter, change));
            return new UpdateResult.Acknowledged(1, 1, null);
        };
        var purge = typeof(Purge).GetMethod("Chats", BindingFlags.Static | BindingFlags.NonPublic);
        await (Task)purge.Invoke(null, [null, " ", DateTime.UnixEpoch]);
        await (Task)purge.Invoke(null, [script.Database(), " a ", DateTime.UnixEpoch]);
        Assert.AreEqual(new BsonArray(), writes[0].Change["$set"]["previousText"]);
        Assert.AreEqual(new BsonArray(), writes[0].Change["$set"]["messageAttachmentKeys"]);
        Assert.AreEqual(10, writes.Count);
        foreach (var (index, id, key, text, sender) in new[] {
            (6, "room", "m", "next", "p"), (8, "empty", "", "", "")
        })
        {
            Assert.AreEqual(new Doc("id", id).Add("archivedAtIso", BsonNull.Value), writes[index].Filter);
            Assert.AreEqual(new Doc("$set", new Doc("lastMessageId", key).Add("lastMessage", text)
                .Add("lastSubjectUserId", BsonNull.Value).Add("lastSenderId", sender)), writes[index].Change);
            Assert.AreEqual(new Doc("$or", new BsonArray { new Doc("lastSenderId", "a"), new Doc("lastSubjectUserId", "a") })
                .Add("id", id).Add("archivedAtIso", new Doc("$ne", BsonNull.Value)), writes[index + 1].Filter);
            Assert.AreEqual(new Doc("$set", new Doc("lastMessage", "Message unavailable").Add("lastSenderId", ""))
                .Add("$unset", new Doc("lastSubjectUserId", "")), writes[index + 1].Change);
        }
        Assert.IsFalse(string.IsNullOrEmpty(writes[0].Change["$set"]["deletedAtIso"].AsString));
        Assert.AreEqual(new Doc("chatId", "room").Add("replyTo.id", "original"), writes[1].Filter);
        var redacted = new Doc("replyTo.sender", "Deleted user").Add("replyTo.text", "Message unavailable");
        var cleared = new Doc("replyTo.senderId", "").Add("replyTo.subjectUserId", "");
        Assert.AreEqual(new Doc("$set", redacted).Add("$unset", cleared), writes[1].Change);
        var quote = writes[1];
        writes.Clear();
        var message = new Doc("_id", "key").Add("chatId", "room").Add("id", "original");
        await Messages.SaveChange(script.Database().GetCollection<Doc>("chatMessages"), message, new Doc("deletedAtIso", "now"));
        foreach (var key in new[] { "reactions", "messageReactionUserIds", "readBy", "messageReadByUserIds" })
            Assert.AreEqual(new BsonArray(), writes[0].Change["$set"][key].AsBsonArray);
        Assert.AreEqual(quote, writes[1]);
        Assert.AreEqual(new Doc("id", "room").Add("archivedAtIso", new Doc("$ne", BsonNull.Value))
            .Add("lastMessageId", "original"), writes[2].Filter);
        Assert.AreEqual(new Doc("$set", new Doc("lastMessage", "Message unavailable").Add("lastSenderId", ""))
            .Add("$unset", new Doc("lastSubjectUserId", "")), writes[2].Change);
    }

    [TestMethod]
    public async Task OnlyCopyQuotesAfterCheckingTheSameRoomSource()
    {
        var input = new Doc { { "id", " original " }, { "sender", "forged" }, { "text", " excerpt " },
            { "senderId", "bad" }, { "subjectUserId", "bad" } };
        var message = new Doc { { "_id", "key" }, { "chatId", "room" }, { "replyTo", Messages.PendingReply(input) } };
        Assert.IsTrue(Messages.PendingReply(new Doc("id", " ")).IsBsonNull);
        Assert.AreEqual(new Doc("id", "original").Add("sender", "").Add("text", ""), message["replyTo"].AsBsonDocument);

        var regular = new Doc("sender", "Alex").Add("senderAvatar", new Doc("id", "a")).Add("text", "full");
        var notice = new Doc("subjectUserId", "b").Add("text", "joined.");
        var unavailable = new Doc("id", "original").Add("sender", "Deleted user").Add("text", "Message unavailable");
        foreach (var (source, expected) in new (Doc, Doc)[] {
            (regular, new Doc("id", "original").Add("sender", "Alex").Add("text", "excerpt").Add("senderId", "a")),
            (notice, new Doc("id", "original").Add("subjectUserId", "b").Add("sender", "System").Add("text", "joined.")),
            (null, unavailable),
            (new Doc("deletedAtIso", "now"), unavailable)
        })
        foreach (int matched in new[] { 0, 1 })
        {
            var script = new MongoRead.Script("chatMessages") { Rows = source == null ? [] : [source] };
            script.Update = (filter, change) => {
                Assert.AreEqual(new Doc("_id", "key").Add("replyTo.id", "original").Add("replyTo.sender", "")
                    .Add("replyTo.text", ""), filter);
                Assert.AreEqual(new Doc("$set", new Doc("replyTo", expected)), change);
                return new UpdateResult.Acknowledged(matched, matched, null);
            };
            var actual = await Messages.FinishReply(script.Database().GetCollection<Doc>("chatMessages"), message, input);
            Assert.AreEqual(new Doc("chatId", "room").Add("id", "original"), script.Filter);
            Assert.AreEqual(matched == 0 ? unavailable : expected, actual);
        }
    }
}
