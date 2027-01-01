using System.Text.Json;
using System.Linq;
using System.Threading.Tasks;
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
    public async Task VotesUseVerifiedProfilesAndMaskDeletedMembers()
    {
        var users = new MongoRead.Script("users")
        {
            Rows = [
                new Doc("userId", "a").Add("name", " 🌍 Alex Smith ").Add("gender", " Female ").Add("images", new BsonArray { BsonNull.Value, " photo " }),
                new Doc("userId", "b").Add("gender", "system").Add("initials", "SYS"),
                new Doc("userId", "c").Add("name", "Carol"),
                new Doc("userId", "d").Add("status", "d"),
                new Doc("userId", "e").Add("profileStatus", "DELETED")
            ]
        };
        var db = users.Database();
        var original = Poll(["a", "b", "c"], ["d", "e", "f"]);
        original["description"] = original.Text("description").Replace("\"userId\"",
            "\"imageUrl\":\"fake\",\"name\":\"Fake\",\"userId\"");
        var saved = await Messages.PreparePolls(db, new BsonArray { original });
        Assert.AreEqual(1, users.Finds);
        Assert.AreEqual(6, users.Filter["userId"]["$in"].AsBsonArray.Count);
        static JsonElement Options(Doc item) => JsonSerializer.Deserialize<JsonElement>(item.Text("description")).GetProperty("options");
        var options = Options(saved[0].AsBsonDocument);
        var votes = options[1].GetProperty("votes");
        static void Check(JsonElement vote, string name, string initials, string gender, string image)
        {
            Assert.AreEqual(name, vote.GetProperty("name").GetString());
            Assert.AreEqual(initials, vote.GetProperty("initials").GetString());
            Assert.AreEqual(gender, vote.GetProperty("gender").GetString());
            Assert.AreEqual(image, vote.GetProperty("imageUrl").GetString());
        }
        Check(votes[0], "🌍 Alex Smith", "🌍S", "woman", "photo");
        Check(votes[1], "b", "SYS", "system", "");
        Check(votes[2], "Carol", "CA", "man", "");
        var people = users.Rows.ToDictionary(u => u.Text("userId"));
        var shown = Options(Messages.PollView(original, people, id => id == "a"));
        var visible = shown[1].GetProperty("votes");
        Assert.AreEqual(2, visible.GetArrayLength());
        Assert.AreEqual("b", visible[0].GetProperty("userId").GetString());
        Assert.AreEqual(options[2].GetRawText(), shown[2].GetRawText());
        foreach (var vote in shown[2].GetProperty("votes").EnumerateArray()) Check(vote, "Deleted user", "DU", "deleted", "");
        users.Failure = "find";
        var untouched = new BsonArray { Poll([], []), BsonNull.Value };
        Assert.AreEqual(untouched, await Messages.PreparePolls(db, untouched));
        try
        {
            await Messages.PreparePolls(db, new BsonArray { original });
            Assert.Fail("Profile lookup failure ignored");
        }
        catch (MongoDB.Driver.MongoException error) { Assert.AreEqual("find", error.Message); }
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
        var escaped = new Doc(old) { ["description"] = old.Text("description").Replace("\"a\"", "\"\\u0061\"") };
        Assert.AreEqual(Poll(["c"], ["b"]), Polls.RemoveVotes(escaped, uid => uid == "a"));
        Assert.AreEqual(new BsonArray { image, second, Poll(["a", "c", "b"], []) }, next);
        Assert.AreEqual(new BsonArray { "a", "c", "b" }, Polls.Voters(new BsonArray { next[2] }));
        Assert.AreEqual(new BsonArray { "a", "c", "b" }, Polls.Voters(next));
        Assert.AreEqual(Poll(["a", "c"], []), Polls.MergeVotes(next, new BsonArray { Poll([], []) }, "b")[2].AsBsonDocument);
        Assert.AreEqual(Poll(["a", "c"], ["b"]), stored[2].AsBsonDocument);
        foreach (var input in new[] { "{}", "{", "null" })
        {
            var empty = new Doc(incoming) { ["description"] = input };
            Assert.AreEqual(Poll(["a", "c"], []), Polls.MergeVotes(next, new BsonArray { empty }, "b")[2].AsBsonDocument);
        }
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
