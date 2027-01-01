using System.Text.Json;
using Microsoft.VisualStudio.TestTools.UnitTesting;
using MongoDB.Bson;
using Doc = MongoDB.Bson.BsonDocument;

namespace MyScoutee.Tests;

[TestClass]
public sealed class ChatPollTest
{
    static Doc Poll(string[] yes, string[] no)
    {
        static object[] Votes(string[] ids) => System.Array.ConvertAll(ids, id => (object)new { userId = id });
        var options = new object[] { null, new { id = "yes", votes = Votes(yes) }, new { id = "no", votes = Votes(no) }, new { id = "maybe" } };
        return new Doc("id", "vote").Add("type", "poll").Add("title", "Choose").Add("description", JsonSerializer.Serialize(new { options }));
    }

    [TestMethod]
    public void VotePreservesHiddenMembersAndOtherAttachments()
    {
        var image = new Doc("id", "other").Add("type", "image");
        var old = Poll(["a", "c"], ["b"]);
        var second = new Doc("id", "second").Merge(old);
        var stored = new BsonArray { image, second, old };
        var incoming = Poll(["b", "forged"], []);
        incoming["title"] = "Replaced";
        var next = Polls.MergeVotes(stored, new BsonArray { image, incoming }, "b");
        Assert.AreEqual(Poll(["c"], ["b"]), Polls.RemoveVotes(old, uid => uid == "a"));
        Assert.AreEqual(new BsonArray { image, second, Poll(["a", "c", "b"], []) }, next);
        Assert.AreEqual(new BsonArray { "a", "c", "b" }, Polls.Voters(new BsonArray { next[2] }));
        Assert.AreEqual(new BsonArray { "a", "c", "b" }, Polls.Voters(next));
        Assert.AreEqual(Poll(["a", "c"], []), Polls.MergeVotes(next, new BsonArray { Poll([], []) }, "b")[2].AsBsonDocument);
        Assert.AreEqual(Poll(["a", "c"], ["b"]), stored[2].AsBsonDocument);
        Assert.AreEqual(new BsonArray { image }, Polls.MergeVotes(stored, new BsonArray { image }, "b"));
        Assert.AreEqual(new BsonArray { incoming }, Polls.MergeVotes(new BsonArray(), new BsonArray { incoming }, "b"));
    }

    [TestMethod]
    public void LegacyAndUnchangedDescriptionsAreRetained()
    {
        foreach (var raw in new[] { "{", "null", "{}", """{"options":{}}""", """{"options":[1,[],{"votes":[null,{}]}]}""" })
        {
            var item = new Doc("id", "vote").Add("type", "poll").Add("description", raw);
            var items = new BsonArray { item };
            Assert.AreEqual(0, Polls.Voters(items).Count);
            Assert.AreSame(item, Polls.RemoveVotes(item, uid => uid == "x"));
            Assert.AreEqual(items, Polls.MergeVotes(items, items, "x"));
        }
    }
}
