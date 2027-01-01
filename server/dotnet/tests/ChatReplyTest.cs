using System;
using System.Collections.Generic;
using System.Reflection;
using System.Threading.Tasks;
using Microsoft.VisualStudio.TestTools.UnitTesting;
using MongoDB.Bson;
using MongoDB.Driver;
using Doc = MongoDB.Bson.BsonDocument;

namespace MyScoutee.Tests;

[TestClass]
public sealed class ChatReplyTest
{
    [TestMethod]
    public async Task PurgeHidesTheSourceBeforeClearingTextAndIdentifiersFromQuotes()
    {
        var script = new MongoRead.Script("chatMessages");
        script.SelectRows = filter => filter.Contains("senderAvatar.id")
            ? [new Doc("_id", "key").Add("chatId", "room").Add("id", "original")] : [];
        var writes = new List<(Doc Filter, Doc Change)>();
        script.Related = new MongoRead.Script("chats");
        script.Update = script.Related.Update = (filter, change) => {
            writes.Add((filter, change));
            return new UpdateResult.Acknowledged(1, 1, null);
        };
        var purge = typeof(Purge).GetMethod("Chats", BindingFlags.Static | BindingFlags.NonPublic);
        await (Task)purge.Invoke(null, [script.Database(), "a", DateTime.UnixEpoch]);
        Assert.IsFalse(string.IsNullOrEmpty(writes[0].Change["$set"]["deletedAtIso"].AsString));
        Assert.AreEqual(new Doc("chatId", "room").Add("replyTo.id", "original"), writes[1].Filter);
        var redacted = new Doc("replyTo.sender", "Deleted user").Add("replyTo.text", "Message unavailable");
        var cleared = new Doc("replyTo.senderId", "").Add("replyTo.subjectUserId", "");
        Assert.AreEqual(new Doc("$set", redacted).Add("$unset", cleared), writes[1].Change);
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
