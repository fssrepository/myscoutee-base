using System;
using System.Text.Json;
using System.Threading.Tasks;
using Microsoft.AspNetCore.Builder;
using Microsoft.AspNetCore.Http;
using Microsoft.VisualStudio.TestTools.UnitTesting;
using MongoDB.Bson;
using Doc = MongoDB.Bson.BsonDocument;

namespace MyScoutee.Tests;

[TestClass]
public sealed class ChatPageTest
{
    [TestMethod]
    public void ChatInitialsPreferSavedValuesAndUseWholeUnicodeCharacters()
    {
        var initials = typeof(Chats).GetMethod("ChatInitials",
            System.Reflection.BindingFlags.NonPublic | System.Reflection.BindingFlags.Static)
            .CreateDelegate<Func<Doc, string, string>>();
        Assert.AreEqual("ID", initials(new Doc("initials", "ID"), ""));
        foreach (var (name, expected) in new[] { ("", "CH"), (" \t ", "CH"), ("ő", "Ő"),
            ("🌍b", "🌍B"), ("  Éva M  Nagy ", "ÉN") })
            Assert.AreEqual(expected, initials(new Doc(), name));
    }

    [TestMethod]
    public async Task DefaultProfileProjectionOmitsBlockListsAndDeduplicatesParticipants()
    {
        var users = new MongoRead.Script("users") { Rows = [new Doc("userId", "a").Add("name", "Alex")] };
        var people = await Chats.Profiles(users.Database(), ["a", "", "a"]);
        Assert.AreEqual("Alex", people["a"]["name"].AsString);
        Assert.AreEqual(new BsonArray { "a" }, users.Filter["userId"]["$in"].AsBsonArray);
        var fields = users.Options.Projection.Render(users.Render).Document;
        Assert.AreEqual(1, fields["name"].AsInt32);
        Assert.IsFalse(fields.Contains("blockedUserIds"));
    }

    [TestMethod]
    public void AttachmentAndDeletedPreviews()
    {
        foreach (var (type, title, expected) in new[]
        {
            (" IMAGE ", " ", "Sent an image"),
            ("event", " ", "Shared an event"),
            ("asset", " ", "Shared an asset"),
            ("voice", " ", "Sent a voice clip"),
            ("poll", " ", "Created a poll"),
            ("link", " ", "Shared a link"),
            ("doc", " Notes ", "Notes"),
            ("file", " ", "Shared an attachment"),
        })
        {
            var row = new Doc("attachments", new BsonArray { new Doc("type", type).Add("title", title), new Doc("type", "poll") });
            Assert.AreEqual(expected, Messages.MessagePreview(row)["lastMessage"].AsString);
            Assert.AreEqual("hi", Messages.MessagePreview(row.Add("text", " hi "))["lastMessage"].AsString);
        }
        Assert.AreEqual("", Messages.MessagePreview(new Doc())["lastMessage"].AsString);
        var deleted = Messages.MessagePreview(new Doc("deletedAtIso", "now").Add("text", "secret").Add("subjectUserId", "b"));
        Assert.AreEqual("Deleted a message", deleted["lastMessage"].AsString);
        Assert.IsTrue(deleted["lastSubjectUserId"].IsBsonNull);
    }

    [TestMethod]
    public void NormalMessageClearsPreviousNoticeSubject()
    {
        var preview = Messages.MessagePreview(new Doc("text", "joined").Add("subjectUserId", "b"));
        Assert.AreEqual("b", preview["lastSubjectUserId"].AsString);
        preview.Merge(Messages.MessagePreview(new Doc("id", "m").Add("text", " hello ").Add("senderAvatar", new Doc("id", "a"))
            .Add("sentAtIso", "now")), true);
        Assert.AreEqual("m", preview["lastMessageId"].AsString);
        Assert.IsTrue(preview["lastSubjectUserId"].IsBsonNull);
        Assert.AreEqual("hello", preview["lastMessage"].AsString);
        Assert.AreEqual("a", preview["lastSenderId"].AsString);
        Assert.AreEqual("now", preview["dateIso"].AsString);
    }

    const string Path = Chats.Root + "/page";

    static Doc Owner() => new Doc("userId", "me").Add("activities", new Doc("chats", 7));

    [TestMethod]
    public async Task NoticeBodiesAndRepliesMatchPreviewVisibilityWithoutInternalIds()
    {
        var person = new Doc("userId", "a").Add("name", " Alex ").Add("blockedUserIds", new BsonArray { "me" });
        var notice = new Doc("id", "m").Add("subjectUserId", "a").Add("sender", "System").Add("text", "joined.");
        var quote = new Doc("id", "t").Add("senderId", "a").Add("sender", "Alex").Add("text", "Hello");
        person["images"] = new BsonArray { "photo" };
        var users = new MongoRead.Script("users") {
            Rows = [person, new Doc("userId", "c")], Related = new MongoRead.Script("userNotifications") { Total = 0 }
        };
        var message = new Doc {
            { "id", "s" }, { "sender", "Alex" }, { "senderAvatar", new Doc("id", "a").Add("initials", "A") },
            { "clientId", "private" }, { "text", "hello" }, { "pinnedByUserId", "a" },
            { "readBy", new BsonArray { new Doc("id", "a"), new Doc("id", "c") } },
            { "reactions", new BsonArray {
                new Doc("userId", " a "),
                new Doc("userId", "c").Add("userName", " Chris ").Add("userGender", " Female ").Add("emoji", " ok ").Add("private", true),
                new Doc("userId", "gone").Add("userName", "Old").Add("userInitials", "O").Add("emoji", "hi").Add("reactedAtIso", " then ")
            } },
            { "attachments", new BsonArray {
                new Doc("ownerUserId", " a ").Add("url", "private"),
                new Doc("ownerUserId", "c").Add("title", " Photo ").Add("lifecycleRevision", 7).Add("internal", true)
                    .Add("status", " unavailable ").Add("sizeBytes", 123),
                new Doc("ownerUserId", "c").Add("type", "link")
            } }
        };
        var messages = new MongoRead.Script("chatMessages") {
            Total = 8, Related = users,
            Rows = [notice, new Doc("id", "n").Add("replyTo", notice), new Doc("id", "p").Add("replyTo", quote),
                new Doc("id", "q").Add("deletedAtIso", "now").Add("replyTo", notice).Add("subjectUserId", "a"),
                new Doc("id", "r").Add("replyTo", new Doc("senderId", "c").Merge(quote)),
                message, new Doc("id", "v").Add("senderAvatar", new Doc("id", "c")).Merge(message),
                new Doc("id", "d").Add("sender", "Old").Add("senderAvatar", new Doc("id", "gone").Add("initials", "O"))
                    .Add("deletedAtIso", "now").Add("deletedByUserId", "a").Add("deletedByName", "Alex")]
        };
        var rooms = new MongoRead.Script("chats") { Related = messages };
        var ctx = new DefaultHttpContext();
        ctx.Items[typeof(Clients)] = rooms.Database();
        foreach (var members in new[] { new BsonArray { "a", "me" }, new BsonArray { "me" }, new BsonArray { "a" } })
        {
            rooms.Rows = [new Doc("id", "room").Add("ownerUserId", "me").Add("channelType", "event").Add("memberIds", members)];
            var items = JsonSerializer.SerializeToElement((await Messages.History(ctx, Owner(), "room"))["items"]);
            var expected = members.Count == 2 ? "Alex joined." : "A member joined.";
            Assert.AreEqual(expected, items[0].GetProperty("text").GetString());
            Assert.AreEqual(expected, items[1].GetProperty("replyTo").GetProperty("text").GetString());
            Assert.AreEqual("System", items[1].GetProperty("replyTo").GetProperty("sender").GetString());
            Assert.AreEqual(members.Count == 2 ? "Alex" : "", items[2].GetProperty("replyTo").GetProperty("sender").GetString());
            Assert.IsFalse(items[2].GetProperty("replyTo").TryGetProperty("senderId", out _));
            Assert.AreEqual("", items[3].GetProperty("text").GetString());
            Assert.AreEqual(JsonValueKind.Null, items[3].GetProperty("replyTo").ValueKind);
            Assert.AreEqual("Alex", items[4].GetProperty("replyTo").GetProperty("sender").GetString());
            var blocked = items[5];
            Assert.AreEqual("hello", blocked.GetProperty("text").GetString());
            Assert.AreEqual("", blocked.GetProperty("senderId").GetString());
            Assert.AreEqual("", blocked.GetProperty("clientId").GetString());
            Assert.AreEqual(members.Count != 2, blocked.TryGetProperty("senderHidden", out var hidden) && hidden.GetBoolean());
            Assert.AreEqual(members.Count == 2 ? "Alex" : "", blocked.GetProperty("senderName").GetString());
            Assert.AreEqual(members.Count == 2 ? "photo" : "", blocked.GetProperty("senderImageUrl").GetString());
            Assert.AreEqual("", blocked.GetProperty("pinnedByUserId").GetString());
            Assert.AreEqual(1, blocked.GetProperty("readBy").GetArrayLength());
            Assert.AreEqual("c", blocked.GetProperty("readBy")[0].GetProperty("id").GetString());
            var reactions = blocked.GetProperty("reactions");
            Assert.AreEqual(2, reactions.GetArrayLength());
            Assert.AreEqual("c", reactions[0].GetProperty("userId").GetString());
            Assert.AreEqual("Chris", reactions[0].GetProperty("userName").GetString());
            Assert.AreEqual("woman", reactions[0].GetProperty("userGender").GetString());
            Assert.IsFalse(reactions[0].TryGetProperty("private", out _));
            Assert.AreEqual("Deleted user", reactions[1].GetProperty("userName").GetString());
            Assert.AreEqual("DU", reactions[1].GetProperty("userInitials").GetString());
            Assert.AreEqual("deleted", reactions[1].GetProperty("userGender").GetString());
            Assert.AreEqual("then", reactions[1].GetProperty("reactedAtIso").GetString());
            Assert.AreEqual(0, blocked.GetProperty("attachments").GetArrayLength());
            var files = items[6].GetProperty("attachments");
            Assert.AreEqual(2, files.GetArrayLength());
            Assert.AreEqual("c", files[0].GetProperty("ownerUserId").GetString());
            Assert.AreEqual("Photo", files[0].GetProperty("title").GetString());
            Assert.AreEqual("unavailable", files[0].GetProperty("status").GetString());
            Assert.AreEqual(123, files[0].GetProperty("sizeBytes").GetInt32());
            Assert.IsFalse(files[0].TryGetProperty("lifecycleRevision", out _));
            Assert.IsFalse(files[0].TryGetProperty("internal", out _));
            Assert.AreEqual("available", files[1].GetProperty("status").GetString());
            Assert.AreEqual(JsonValueKind.Null, files[1].GetProperty("sizeBytes").ValueKind);
            Assert.AreEqual("c", items[6].GetProperty("senderId").GetString());
            Assert.AreEqual("Deleted user", items[7].GetProperty("senderName").GetString());
            Assert.AreEqual("DU", items[7].GetProperty("senderInitials").GetString());
            Assert.AreEqual("", items[7].GetProperty("senderImageUrl").GetString());
            Assert.AreEqual("", items[7].GetProperty("deletedByName").GetString());
            Assert.AreEqual("", items[7].GetProperty("deletedByUserId").GetString());
            Assert.IsFalse(items.GetRawText().Contains("subjectUserId"));
            Assert.AreEqual(new BsonArray { "a", "c", "gone" }, users.Filter["userId"]["$in"].AsBsonArray);
        }
    }

    [TestMethod]
    public async Task MessageTargetSeeksByTimeAndIdWithinResolvedRoom()
    {
        const string at = "2026-01-03T08:00:00Z";
        Doc Row(string id) => new Doc("id", id).Add("sentAtIso", at).Add("senderAvatar", new Doc("id", "peer"));
        var inbox = new MongoRead.Script("userNotifications") { Total = 2 };
        var users = new MongoRead.Script("users") { Rows = [new Doc("userId", "peer")], Related = inbox };
        var messages = new MongoRead.Script("chatMessages") { Total = 14001, Related = users };
        var rooms = new MongoRead.Script("chats") {
            Related = messages, Rows = [new Doc("id", "room").Add("ownerUserId", "me")]
        };
        bool missing = false, boundary = true;
        messages.SelectRows = filter => {
            if (filter.Contains("id")) {
                Assert.AreEqual(new Doc("chatId", "room").Add("id", "m"), filter);
                return missing ? [] : [Row("m")];
            }
            if (filter.Contains("$or")) {
                Assert.AreEqual(new Doc("_id", 0).Add("id", 1).Add("sentAtIso", 1),
                    messages.Options.Projection.Render(messages.Render).Document);
                Assert.AreEqual(1, messages.Options.Skip);
                Assert.AreEqual(new Doc("$gt", "m"), filter["$or"][1]["id"]);
                messages.Total = 14005;
                return boundary ? [Row("z")] : [];
            }
            return messages.Rows;
        };
        async Task<JsonElement> Read(string cursor)
        {
            var ctx = new DefaultHttpContext();
            ctx.Items[typeof(Clients)] = rooms.Database();
            ctx.Request.QueryString = new QueryString("?limit=2&targetMessageId=%20m%20&cursor=" + Uri.EscapeDataString(cursor));
            return JsonSerializer.SerializeToElement(await Messages.History(ctx, Owner(), " room "));
        }
        messages.Rows = [Row("m"), Row("b"), Row("a")];
        var page = await Read("  ");
        Assert.AreEqual(14005, page.GetProperty("total").GetInt32());
        Assert.AreEqual(2, page.GetProperty("notificationUnread").GetInt32());
        Assert.AreEqual(2, page.GetProperty("items").GetArrayLength());
        Assert.AreEqual(new Doc("$lt", "z"), messages.Filter["$and"][1]["$or"][1]["id"]);
        var cursor = page.GetProperty("nextCursor").GetString();
        Assert.AreEqual(JsonSerializer.Serialize(new { id = "b", at }), cursor);
        messages.Rows = [Row("a")];
        Assert.AreEqual(JsonValueKind.Null, (await Read(cursor)).GetProperty("nextCursor").ValueKind);
        Assert.AreEqual(new Doc("$lt", "b"), messages.Filter["$and"][1]["$or"][1]["id"]);
        boundary = false;
        Assert.AreEqual(1, (await Read("")).GetProperty("total").GetInt32());
        messages.Total = 1;
        Assert.AreEqual(1, (await Read("")).GetProperty("total").GetInt32());
        missing = true;
        var error = await Assert.ThrowsAsync<BadHttpRequestException>(() => Read(""));
        Assert.AreEqual(404, error.StatusCode);
    }

    [TestMethod]
    public async Task ArchivedHistoryKeepsNanosecondCutoffAcrossPagesWithoutMarkingRead()
    {
        await using var app = WebApplication.CreateSlimBuilder().Build();
        app.MapMessages();
        const string sent = "2026-01-03T08:00:00Z", first = "2026-01-03T08:00:01.100000001Z", last = "2026-01-03T08:00:01.100000002Z";
        var archive = new Doc("id", "room").Add("ownerUserId", "me");
        var inbox = new MongoRead.Script("userNotifications") { Total = 2 };
        var users = new MongoRead.Script("users") { Rows = [Owner()], Related = inbox };
        var messages = new MongoRead.Script("chatMessages") { Total = 2, Related = users };
        var rooms = new MongoRead.Script("chats") {
            Related = messages, SelectRows = filter => filter["archivedAtIso"].IsBsonNull ? [] : [archive]
        };
        async Task<JsonElement> Read(string cursor)
        {
            var ctx = await rooms.Get(app, Chats.Root + "/{id}/messages",
                "?userId=me&limit=1&cursor=" + Uri.EscapeDataString(cursor), Owner(), r => r.Request.RouteValues["id"] = "room");
            return await JsonSerializer.DeserializeAsync<JsonElement>(ctx.Response.Body);
        }
        var item = new Doc {
            { "id", "m" }, { "sentAtIso", sent }, { "senderAvatar", new Doc("id", "me") },
            { "text", "last" }, { "editedAtIso", last },
            { "previousText", new BsonArray {
                new Doc("text", "original"), new Doc("text", "first").Add("editedAtIso", first),
                new Doc("text", "invalid").Add("editedAtIso", "bad"), BsonNull.Value
            } }
        };
        var anchor = JsonSerializer.Serialize(new { id = "m", at = sent });
        foreach (var (cutoff, expected) in new[] {
            (sent, "original"), ("2026-01-03T10:00:01.1+02:00", "original"), (first, "first"), (last, "last")
        })
        {
            archive["archivedAtIso"] = cutoff;
            messages.Rows = [new Doc(item)];
            var page = await Read("""{"id":"ignored"}""");
            Assert.AreEqual(new Doc("chatId", "room").Add("sentAtIso", new Doc("$lte", cutoff)), messages.Filter);
            Assert.AreEqual(expected, page.GetProperty("items")[0].GetProperty("text").GetString());
            Assert.IsTrue(page.GetProperty("items")[0].GetProperty("mine").GetBoolean());
            Assert.IsNull(page.GetProperty("read").GetString());
            Assert.AreEqual(anchor, page.GetProperty("nextCursor").GetString());
        }
        messages.Rows = [new Doc(item) { ["editedAtIso"] = "bad", ["previousText"] = new BsonArray(), ["sentAtIso"] = "" }, item];
        var next = await Read(anchor);
        var clauses = messages.Filter["$and"].AsBsonArray;
        Assert.AreEqual(last, clauses[0]["sentAtIso"]["$lte"].AsString);
        Assert.AreEqual(sent, clauses[1]["$or"][0]["sentAtIso"]["$lt"].AsString);
        Assert.AreEqual("m", clauses[1]["$or"][1]["id"]["$lt"].AsString);
        Assert.AreEqual("Message unavailable", next.GetProperty("items")[0].GetProperty("text").GetString());
        Assert.AreEqual("""{"id":"m"}""", next.GetProperty("nextCursor").GetString());
        Assert.IsNull(next.GetProperty("read").GetString());
        Assert.AreEqual(5, inbox.Counts);
        messages.Rows = [new Doc(item) { ["deletedAtIso"] = last }];
        Assert.AreEqual("", (await Read("")).GetProperty("items")[0].GetProperty("text").GetString());
        messages.Rows = [new Doc(item) { ["editedAtIso"] = "" }];
        Assert.AreEqual("last", (await Read("")).GetProperty("items")[0].GetProperty("text").GetString());
        rooms.SelectRows = _ => [new Doc("id", "room").Add("ownerUserId", "me")];
        messages.Rows = [item];
        var own = await Read(anchor);
        Assert.IsTrue(own.GetProperty("items")[0].GetProperty("mine").GetBoolean());
        Assert.IsNull(own.GetProperty("read").GetString());
    }

    [TestMethod]
    public async Task MemberNoticePreviewsFollowVisibilityAndMembership()
    {
        await using var app = WebApplication.CreateSlimBuilder().Build();
        app.MapChats();
        var room = new Doc("id", "r").Add("ownerUserId", "me").Add("channelType", "event")
            .Add("lastMessage", "joined.").Add("lastSubjectUserId", "a");
        var users = new MongoRead.Script("users");
        var rooms = new MongoRead.Script("chats") { Rows = [room], Related = users };
        var blocked = new Doc("blockedUserIds", new BsonArray { "me" });
        var both = new BsonArray { "a", "me" };
        var me = new BsonArray { "me" };
        foreach (var (members, profile, name) in new (BsonArray, Doc, string)[] {
            (both, blocked, "Alex"), (me, blocked, "A member"), (new BsonArray { "a" }, blocked, "A member"),
            (me, new Doc(), "Alex"), (both, new Doc("status", "d"), "A member"),
            (me, new Doc("profileStatus", "DELETED"), "A member"), (me, null, "A member")
        })
        {
            room["memberIds"] = members;
            users.Rows = profile == null ? [] : [new Doc(profile).Add("userId", "a").Add("name", " Alex ")];
            foreach (var path in new[] { "/page", "/by-id/{id}", "/{id}/header-sync" })
            {
                var ctx = await rooms.Get(app, Chats.Root + path, "?userId=me", Owner(), r => r.Request.RouteValues["id"] = "r");
                var result = await JsonSerializer.DeserializeAsync<JsonElement>(ctx.Response.Body);
                var item = path == "/page" ? result.GetProperty("items")[0] : result;
                Assert.AreEqual(name + " joined.", item.GetProperty("lastMessage").GetString());
                Assert.IsFalse(item.TryGetProperty("lastSubjectUserId", out _));
                Assert.IsTrue(users.Filter["userId"]["$in"].AsBsonArray.Contains("a"));
            }
        }
        users.Failure = "find";
        try {
            await rooms.Get(app, Chats.Root + "/{id}/header-sync", "?userId=me", Owner(), r => r.Request.RouteValues["id"] = "r");
            Assert.Fail("Unexpected notice after subject read failure");
        } catch (BadHttpRequestException e) { Assert.AreEqual(503, e.StatusCode); }
    }

    [TestMethod]
    public async Task PersonalBlocksHideGroupLabelsMembersAndHeaderSenders()
    {
        await using var app = WebApplication.CreateSlimBuilder().Build();
        app.MapChats();
        var me = Owner();
        var bob = new Doc("userId", "bob");
        var room = new Doc {
            { "id", "r" }, { "ownerUserId", "me" }, { "memberIds", new BsonArray { "me", "bob", "c" } },
            { "contactGroup", true }, { "channelType", "contact" }, { "avatar", "B" }, { "title", "Bob" },
            { "lastSenderId", "bob" }, { "invitedByUserId", "bob" }, { "lastMessage", "hello" }
        };
        var users = new MongoRead.Script("users") {
            SelectRows = filter => filter.Contains("blockedUserIds") ? [] : [me, bob, new Doc("userId", "c")]
        };
        var rooms = new MongoRead.Script("chats") { Rows = [room], Related = users };
        const string header = "/{id}/header-sync";
        async Task<JsonElement> Read(string suffix)
        {
            var ctx = await rooms.Get(app, Chats.Root + suffix, "?userId=me", me, req => req.Request.RouteValues["id"] = "r");
            return await JsonSerializer.DeserializeAsync<JsonElement>(ctx.Response.Body);
        }
        foreach (var incoming in new[] { false, true })
        {
            me["blockedUserIds"] = incoming ? new BsonArray() : new BsonArray { " bob " };
            bob["blockedUserIds"] = incoming ? new BsonArray { "me" } : new BsonArray();
            var item = (await Read("/page")).GetProperty("items")[0];
            Assert.AreEqual("""["me","c"]""", item.GetProperty("memberIds").GetRawText());
            Assert.AreEqual(2, item.GetProperty("members").GetArrayLength());
            foreach (var key in new[] { "title", "avatar", "lastSenderId" })
                Assert.AreEqual("", item.GetProperty(key).GetString());
            Assert.IsFalse(item.TryGetProperty("invitedByUserId", out _));
            Assert.AreEqual("hello", item.GetProperty("lastMessage").GetString());
            Assert.AreEqual(item.GetRawText(), (await Read("/by-id/{id}")).GetRawText());
            var before = users.Finds;
            var result = await Read(header);
            Assert.IsNull(result.GetProperty("lastSenderId").GetString());
            Assert.AreEqual("hello", result.GetProperty("lastMessage").GetString());
            Assert.AreEqual(before + (incoming ? 1 : 0), users.Finds);
            if (incoming) Assert.AreEqual(new Doc("userId", "bob").Add("blockedUserIds", new Doc("$ne", "me")), users.Filter);
        }
        room["channelType"] = "event";
        room["invitedByUserId"] = "c";
        var group = await Read("/by-id/{id}");
        Assert.AreEqual("Bob", group.GetProperty("title").GetString());
        Assert.AreEqual("c", group.GetProperty("invitedByUserId").GetString());
        room["invitedByUserId"] = "me";
        Assert.IsFalse((await Read("/by-id/{id}")).TryGetProperty("invitedByUserId", out _));
        room["ownerUserId"] = "c";
        room["invitedByUserId"] = "bob";
        bob.Remove("blockedUserIds");
        Assert.IsFalse((await Read("/by-id/{id}")).TryGetProperty("invitedByUserId", out _));
        try { await Read(header); Assert.Fail("Unexpected header access"); }
        catch (BadHttpRequestException error) { Assert.AreEqual(404, error.StatusCode); }
        room["ownerUserId"] = "me";
        users.SelectRows = null;
        users.Rows = [bob];
        foreach (var sender in new[] { "me", "bob" })
        {
            room["lastSenderId"] = sender;
            Assert.AreEqual(sender, (await Read(header)).GetProperty("lastSenderId").GetString());
        }
        users.Failure = "find";
        try { await Read(header); Assert.Fail("Unexpected header access"); }
        catch (BadHttpRequestException error) { Assert.AreEqual(503, error.StatusCode); }
    }

    [TestMethod]
    public async Task MemberCursorKeepsFullRosterFiltersAndSkipsMissingOrPendingMembers()
    {
        await using var app = WebApplication.CreateSlimBuilder().Build();
        app.MapChats();
        var owner = Owner().Add("blockedUserIds", new BsonArray { " z " });
        var room = new Doc("ownerUserId", "me").Add("id", "r").Add("memberIds", new BsonArray { " me ", "b", "b", "", "c", "z" });
        var users = new MongoRead.Script("users") {
            Total = 3,
            Rows = [new Doc("userId", "b").Add("name", " 🌍 Bob Jones ").Add("gender", " WOMAN ")
                .Add("images", new BsonArray { BsonNull.Value, " ", " image " }), new Doc("userId", "c")]
        };
        var rooms = new MongoRead.Script("chats") { Rows = [room], Related = users };
        async Task<JsonElement> Read(string query)
        {
            var ctx = await rooms.Get(app, Chats.Root + "/{id}/members/page", "?userId=me" + query, owner,
                req => req.Request.RouteValues["id"] = "r");
            return await JsonSerializer.DeserializeAsync<JsonElement>(ctx.Response.Body);
        }
        var result = await Read("&limit=1&cursor=" + Uri.EscapeDataString("""{"id":"a"}"""));
        Assert.AreEqual(3, result.GetProperty("total").GetInt32());
        Assert.AreEqual("""{"id":"b"}""", result.GetProperty("nextCursor").GetString());
        var item = result.GetProperty("items")[0];
        Assert.AreEqual("🌍B", item.GetProperty("initials").GetString());
        Assert.AreEqual("woman", item.GetProperty("gender").GetString());
        Assert.AreEqual("image", item.GetProperty("imageUrl").GetString());
        var match = users.Filter["$and"][0];
        Assert.AreEqual(new BsonArray { "me", "b", "c", "z" }, match["userId"]["$in"]);
        Assert.AreEqual(new BsonArray { "z" }, match["userId"]["$nin"]);
        Assert.AreEqual("me", match["blockedUserIds"]["$ne"].AsString);
        Assert.AreEqual("a", users.Filter["$and"][1]["userId"]["$gt"].AsString);
        Assert.AreEqual(2, users.Options.Limit);
        Assert.AreEqual(1, users.Counts);
        users.Rows = [new Doc("userId", "c"), new Doc("userId", "d").Add("initials", "DD")];
        result = await Read("");
        Assert.AreEqual("C", result.GetProperty("items")[0].GetProperty("initials").GetString());
        Assert.AreEqual("DD", result.GetProperty("items")[1].GetProperty("initials").GetString());
        users.Failure = "find";
        try { await Read(""); Assert.Fail("Unexpected room access"); }
        catch (BadHttpRequestException error) { Assert.AreEqual(503, error.StatusCode); }
        Assert.AreEqual(0, (await Read("&pendingOnly=true")).GetProperty("total").GetInt32());
        room.Remove("memberIds");
        Assert.AreEqual(0, (await Read("")).GetProperty("total").GetInt32());
        Assert.AreEqual(3, users.Finds);
    }

    [TestMethod]
    public async Task RoomReadFailuresReturnServiceUnavailable()
    {
        await using var app = WebApplication.CreateSlimBuilder().Build();
        app.MapChats();
        var rows = new MongoRead.Script("chats") { Failure = "find" };
        foreach (var route in new[] { "", "/page", "/by-id/{id}", "/{id}/members/page", "/{id}/header-sync" })
        {
            try
            {
                await rows.Get(app, Chats.Root + route, "?userId=me", Owner(), req => req.Request.RouteValues["id"] = "r");
                Assert.Fail("Unexpected successful read");
            }
            catch (BadHttpRequestException error) { Assert.AreEqual(503, error.StatusCode); }
        }
    }

    [TestMethod]
    public async Task SupportPagesSelectWorkspaceAndViewerCopyBeforeStatusAndDate()
    {
        await using var app = WebApplication.CreateSlimBuilder().Build();
        app.MapChats();
        var admin = Owner().Add("workspaceGroupId", "team").Add("hostTier", " Admin ");
        var rows = new MongoRead.Script("chats") {
            Rows = [new Doc("metadata", new BsonArray { new Doc("total", 5) })
                .Add("items", new BsonArray { new Doc("id", "case") })]
        };
        const string query = "&contextFilter=service&adminServiceOnly=TRUE&limit=1";
        async Task<JsonElement> Read(Doc owner, string parameters)
        {
            var ctx = await rows.Get(app, Path, "?userId=me" + parameters, owner);
            return await JsonSerializer.DeserializeAsync<JsonElement>(ctx.Response.Body);
        }
        foreach (var prefix in new[] { "", query })
        {
            var empty = await Read(Owner(), prefix + "&rangeStartIso=2026-04-02&rangeEndIso=2026-04-01T10:00");
            Assert.AreEqual(0, empty.GetProperty("total").GetInt32());
            Assert.AreEqual(7, empty.GetProperty("chats").GetInt32());
        }
        Assert.AreEqual(0, (await Read(new Doc(), "")).GetProperty("total").GetInt32());
        try { await Read(Owner(), query); Assert.Fail("Unexpected support access"); }
        catch (BadHttpRequestException error) { Assert.AreEqual(403, error.StatusCode); }
        Assert.AreEqual(0, rows.Finds);
        Assert.IsNull(rows.Pipeline);
        var result = await Read(admin, query + "&rangeStartIso=2026-03-01&rangeEndIso=2026-04-01T01:00:00.123456%2B01:00" +
            "&secondaryFilter=relevant&sortDirection=ASC&supportCaseFilter=+Solved+");
        Assert.AreEqual(5, result.GetProperty("total").GetInt32());
        Assert.AreEqual("1", result.GetProperty("nextCursor").GetString());
        Assert.AreEqual("case", result.GetProperty("items")[0].GetProperty("id").GetString());
        var stages = rows.Pipeline;
        Assert.AreEqual("team", stages[0]["$match"]["supportBaseGroupId"].AsString);
        Assert.AreEqual("$id", stages[3]["$group"]["_id"].AsString);
        Assert.AreEqual("solved", stages[5]["$match"]["supportCase.status"].AsString);
        Assert.AreEqual(new Doc("$gte", "2026-03-01T00:00:00Z").Add("$lte", "2026-04-01T00:00:00.123Z"),
            stages[5]["$match"]["dateIso"].AsBsonDocument);
        Assert.AreEqual(1, stages[6]["$facet"]["items"][0]["$sort"]["unread"].AsInt32);
        rows.Rows = [];
        var demo = new Doc("userId", "admin-demo-ava");
        Assert.AreEqual(0, (await Read(demo, query + "&rangeStartIso=2026-02-30&rangeEndIso=invalid")).GetProperty("total").GetInt32());
        Assert.AreEqual(6, rows.Pipeline.Count);
        rows.Rows = [new Doc("metadata", new BsonArray()).Add("items", new BsonArray())];
        result = await Read(Owner().Add("statusText", "ADMIN WORKSPACE"),
            query + "&rangeStartIso=1970-01-01T00:00:00Z&rangeEndIso=1970-01-01");
        Assert.AreEqual(0, result.GetProperty("total").GetInt32());
        Assert.AreEqual(new Doc("$gte", "1970-01-01T00:00:00Z"), rows.Pipeline[5]["$match"]["dateIso"]);
        rows.Failure = "aggregate";
        try { await Read(admin, query); Assert.Fail("Unexpected support result"); }
        catch (BadHttpRequestException error) { Assert.AreEqual(503, error.StatusCode); }
    }

    [TestMethod]
    public async Task SupportCasesOnlyExposeNormalizedPublicFields()
    {
        await using var app = WebApplication.CreateSlimBuilder().Build();
        app.MapChats();
        var rows = new MongoRead.Script("chats") {
            Rows = [new Doc("id", "plain"), new Doc("id", "c-support-admin-42"), new Doc("channelType", " SUPPORTCASE "),
                new Doc("supportCase", new Doc("status", "other").Add("assignee", new Doc("userId", "  ")))]
        };
        string[] statuses = ["Warned", "Picked", "Solved", "Blocked"];
        foreach (var status in statuses)
            rows.Rows.Add(new Doc("supportCase", new Doc("status", $" {status} ").Add("updatedAtIso", " now ")
                .Add("internal", "private").Add("assignee", new Doc("userId", " a ").Add("name", " Ada ")
                .Add("initials", " A ").Add("internal", "private"))));
        var ctx = await rows.Get(app, Path, "?userId=me&limit=20", Owner());
        using var json = await JsonDocument.ParseAsync(ctx.Response.Body);
        var items = json.RootElement.GetProperty("items");
        Assert.AreEqual(JsonValueKind.Null, items[0].GetProperty("supportCase").ValueKind);
        for (int i = 1; i < 4; i++)
            Assert.AreEqual(JsonSerializer.Serialize(new { status = "pending", assignee = (object)null, updatedAtIso = "" }),
                items[i].GetProperty("supportCase").GetRawText());
        for (int i = 0; i < statuses.Length; i++)
            Assert.AreEqual(JsonSerializer.Serialize(new { status = statuses[i].ToLowerInvariant(),
                assignee = new { userId = "a", name = "Ada", initials = "A" }, updatedAtIso = "now" }),
                items[i + 4].GetProperty("supportCase").GetRawText());
    }

    [TestMethod]
    public async Task CombinedContextsKeepOwnerDatesAndStableOrdering()
    {
        await using var app = WebApplication.CreateSlimBuilder().Build();
        app.MapChats();
        var rows = new MongoRead.Script("chats") { Rows = [new Doc("id", "a").Add("title", " Ada ")] };
        var ctx = await rows.Get(app, Path, "?userId=me&contextFilter=+contacts,appSupport,unknown+&cursor=+2+&limit=110" +
            "&sort=Relevance&sortDirection=ASC&rangeStartIso=+2026-03-01+&rangeEndIso=2026-04-01", Owner());
        using var json = await JsonDocument.ParseAsync(ctx.Response.Body);
        Assert.AreEqual(7, json.RootElement.GetProperty("chats").GetInt32());
        Assert.AreEqual(3, json.RootElement.GetProperty("total").GetInt32());
        Assert.AreEqual("Ada", json.RootElement.GetProperty("items")[0].GetProperty("title").GetString());
        Assert.IsNull(json.RootElement.GetProperty("nextCursor").GetString());
        Assert.AreEqual(new Doc {
            { "ownerUserId", "me" }, { "archivedAtIso", BsonNull.Value },
            { "channelType", new Doc("$in", new BsonArray { "contact", "appSupport", "supportCase" }) },
            { "dateIso", new Doc("$gte", "2026-03-01").Add("$lte", "2026-04-01") }
        }, rows.Filter);
        Assert.AreEqual(100, rows.Options.Limit);
        Assert.AreEqual(2, rows.Options.Skip);
        Assert.AreEqual(new Doc("unread", 1).Add("dateIso", -1).Add("id", 1), rows.Options.Sort.Render(rows.Render));
        await rows.Get(app, Path, "?userId=me&contextFilter=contacts", Owner());
        Assert.AreEqual("contact", rows.Filter["channelType"].AsString);
        await rows.Get(app, Path, "?userId=me&contextFilter=service", Owner());
        Assert.AreEqual(new BsonArray { "appSupport", "supportCase" }, rows.Filter["channelType"]["$in"]);
        await rows.Get(app, Chats.Root, "?userId=me&contextFilter=service&limit=1&cursor=5&sort=relevance", Owner());
        Assert.IsFalse(rows.Filter.Contains("channelType"));
        Assert.AreEqual(new Doc("dateIso", -1).Add("id", 1), rows.Options.Sort.Render(rows.Render));
        Assert.AreEqual(0, rows.Options.Skip);
        Assert.AreEqual(100, rows.Options.Limit);
        Assert.AreEqual(0, rows.Counts);
    }

    [TestMethod]
    public void InvalidOffsetsAndCursorFieldsFallBackToFirstPage()
    {
        var ctx = new DefaultHttpContext();
        foreach (var cursor in new[] { "-2", "2147483648", "1.2", "garbage", "" })
        {
            ctx.Request.QueryString = new QueryString("?limit=-1&cursor=" + cursor);
            Assert.AreEqual((0, 10), Chats.Bounds(ctx));
        }
        Assert.AreEqual("0", Chats.ReadCursor("""{"id":"0","at":null,"unread":null}""")!.id);
        foreach (var raw in new[] { "{", "{}", """{"id":1}""", """{"id":"a","at":1}""", """{"id":"a"}{}""",
            """{"id":"a","unread":1.0}""", """{"id":"a","unread":1e0}""", """{"id":"a","unread":2147483648}""" })
            Assert.IsNull(Chats.ReadCursor(raw));
        var page = Chats.Page([new()], 7, long.MaxValue);
        Assert.AreEqual((long)int.MaxValue, page["total"]);
        Assert.AreEqual("8", page["nextCursor"]);
    }

    [TestMethod]
    public async Task EmptyOffsetKeepsTotalAndReadEndpointsRequireUserParameter()
    {
        await using var app = WebApplication.CreateSlimBuilder().Build();
        app.MapChats();
        var rows = new MongoRead.Script("chats") { Total = 3 };
        try { await rows.Get(app, Path, actor: Owner()); Assert.Fail("Missing userId accepted"); }
        catch (BadHttpRequestException e) { Assert.AreEqual(400, e.StatusCode); }
        var ctx = await rows.Get(app, Path, "?userId=me&cursor=5", Owner());
        var page = await JsonSerializer.DeserializeAsync<JsonElement>(ctx.Response.Body);
        Assert.AreEqual(3, page.GetProperty("total").GetInt32());
        Assert.IsNull(page.GetProperty("nextCursor").GetString());
        Assert.AreEqual(1, rows.Counts);
        rows.Rows = [new Doc("id", "a").Add("dateIso", "when")];
        ctx = await rows.Get(app, Path, "?userId=me&limit=1", Owner());
        page = await JsonSerializer.DeserializeAsync<JsonElement>(ctx.Response.Body);
        Assert.AreEqual("""{"id":"a","at":"when"}""", page.GetProperty("nextCursor").GetString());
    }

    [TestMethod]
    public async Task MissingDateOnlyUsesNumericCursorOnFirstPage()
    {
        await using var app = WebApplication.CreateSlimBuilder().Build();
        app.MapChats();
        const string anchor = """{"id":"a","at":"when","unread":2}""";
        foreach (var seek in new[] { false, true })
        foreach (var dated in new[] { false, true })
        {
            var item = new Doc("id", "a");
            if (dated) item.Add("dateIso", "when").Add("unread", 2);
            var rows = new MongoRead.Script("chats") { Total = long.MaxValue, Rows = [item] };
            if (seek) rows.Rows.Add(new Doc("id", "b"));
            var ctx = await rows.Get(app, Path, "?userId=me&limit=1&cursor=" + (seek ? Uri.EscapeDataString(anchor) : ""), Owner());
            using var json = await JsonDocument.ParseAsync(ctx.Response.Body);
            Assert.AreEqual(int.MaxValue, json.RootElement.GetProperty("total").GetInt32());
            Assert.AreEqual(1, json.RootElement.GetProperty("items").GetArrayLength());
            Assert.AreEqual(dated ? anchor : seek ? null : "1", json.RootElement.GetProperty("nextCursor").GetString());
            Assert.AreEqual(seek ? 2 : 1, rows.Options.Limit);
        }
    }

    [TestMethod]
    public async Task ContinuationsRespectTiesAndMissingUnreadValues()
    {
        await using var app = WebApplication.CreateSlimBuilder().Build();
        app.MapChats();
        foreach (var asc in new[] { true, false })
        foreach (var unread in new int?[] { null, 2 })
        {
            var rows = new MongoRead.Script("chats") { Total = 8, Rows = [new Doc("id", "b")] };
            var cursor = Uri.EscapeDataString(JsonSerializer.Serialize(new Chats.Anchor("a", "d", unread)));
            var query = "?userId=me&cursor=" + cursor + "&sortDirection=" + (asc ? "asc" : "desc");
            var ctx = await rows.Get(app, Path, query + "&secondaryFilter=RELEVANT", Owner());
            using var json = await JsonDocument.ParseAsync(ctx.Response.Body);
            Assert.IsNull(json.RootElement.GetProperty("nextCursor").GetString());
            var choices = rows.Filter["$and"][1]["$or"].AsBsonArray;
            var op = asc ? "$gt" : "$lt";
            Assert.AreEqual("a", choices[1]["id"]["$gt"].AsString);
            if (unread.HasValue)
            {
                Assert.AreEqual(2, choices[2]["unread"][op].AsInt32);
                if (!asc) Assert.IsTrue(choices[3]["unread"].IsBsonNull);
            }
            else if (asc) Assert.IsTrue(choices[2]["unread"]["$ne"].IsBsonNull);
            else Assert.AreEqual(2, choices.Count);
            await rows.Get(app, Path, query, Owner());
            Assert.AreEqual("d", rows.Filter["$and"][1]["$or"][0]["dateIso"][op].AsString);
        }
    }
}
