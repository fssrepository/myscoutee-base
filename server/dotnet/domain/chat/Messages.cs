using System.Text.Json;
using StackExchange.Redis;
using static MyScoutee.Chats;
namespace MyScoutee;

public static class Messages
{
    public const string Stream = "activities:chat:messages";
    internal static readonly Doc Order = new() { { "sentAtIso", -1 }, { "id", -1 } };
    public static async Task<Dictionary<string, bool>> ActivityRecipients(IMongoDatabase db, List<Doc> copies, string sender)
    {
        var owners = copies.Select(c => c.Text("ownerUserId")).Where(id => id.Length > 0).ToHashSet();
        if (copies.Count > 0 && !(copies[0].Text("channelType") == "contact" && !copies[0].Flag("contactGroup") && copies.Count <= 2))
        {
            var filter = new Doc("$or", new BsonArray {
                new Doc("userId", sender),
                new Doc("userId", new Doc("$in", new BsonArray(owners))).Add("blockedUserIds", sender)
            });
            try
            {
                var users = await db.Table("users").Find(filter).Project<Doc>(new Doc("userId", 1).Add("blockedUserIds", 1)).ToListAsync();
                foreach (var user in users)
                    if (user.Text("userId") == sender) owners.ExceptWith(ChatAccess.BlockedIds(user));
                    else owners.Remove(user.Text("userId"));
            }
            catch (MongoException) { return []; }
        }
        return owners.ToDictionary(id => id, _ => true);
    }

    public static async Task Publish(HttpContext ctx, View chatEvent, List<Doc>? copies = null)
    {
        if (copies != null)
        {
            if (chatEvent["senderId"] is not string sender) return;
            var recipients = await ActivityRecipients(ctx.Db(), copies, sender);
            if (recipients.Count == 0) return;
            chatEvent["recipientIds"] = recipients;
        }
        var floor = DateTimeOffset.UtcNow.AddDays(-30).ToUnixTimeMilliseconds() + "-0";
        try {
            await ctx.Databases().Redis.GetDatabase().ExecuteAsync("XADD", Stream, "MINID", "~", floor, "*", "payload", JsonSerializer.Serialize(chatEvent), "demo", ctx.IsDemo() ? "true" : "false");
        }
        catch (Exception error) when (error is RedisException or RedisTimeoutException)
        {
            Console.Error.WriteLine("Unable to publish chat stream event");
        }
    }
    static bool Missing(Doc? user) => user == null || user.Text("status").Equals("D", StringComparison.OrdinalIgnoreCase)
        || user.Text("profileStatus").Equals("deleted", StringComparison.OrdinalIgnoreCase);

    internal static string Gender(string value) => value.ToLowerInvariant() switch
    {
        "system" => "system",
        "deleted" => "deleted",
        ['w' or 'f', ..] => "woman",
        _ => "man"
    };

    static string Image(Doc? user, string gender) => gender == "deleted" || user == null ? "" :
        ChatAccess.ProfileStrings(user, "images").FirstOrDefault() ?? "";

    static View Icon(Doc avatar, Dictionary<string, Doc> people)
    {
        var id = avatar.Text("id");
        var user = people.GetValueOrDefault(id);
        var missing = id != "" && Missing(user);
        var gender = missing ? "deleted" : Gender(avatar.Text("gender"));
        return new View { { "id", id }, { "initials", missing ? "DU" : avatar.Text("initials") },
            { "gender", gender }, { "imageUrl", Image(user, gender) } };
    }

    static View ReactionView(Doc row, Dictionary<string, Doc> people)
    {
        var reaction = row.Strings("emoji userId userName userInitials userGender reactedAtIso");
        var uid = row.Text("userId");
        if (uid != "" && Missing(people.GetValueOrDefault(uid)))
        {
            reaction["userName"] = "Deleted user";
            reaction["userInitials"] = "DU";
            reaction["userGender"] = "deleted";
        }
        else reaction["userGender"] = Gender(row.Text("userGender"));
        return reaction;
    }

    public static Doc PollView(Doc item, Dictionary<string, Doc> people, Func<string, bool>? hidden = null) =>
        Polls.MapVotes(item, hidden, id =>
        {
            var user = people.GetValueOrDefault(id);
            if (Missing(user)) return new Doc { { "name", "Deleted user" }, { "initials", "DU" },
                { "gender", "deleted" }, { "imageUrl", "" } };
            if (hidden != null) return null;
            var name = user.Text("name") is { Length: > 0 } display ? display : id;
            var gender = Gender(user.Text("gender"));
            return new Doc { { "name", name }, { "initials", ChatInitials(user!, name) },
                { "gender", gender }, { "imageUrl", Image(user, gender) } };
        });

    public static async Task<BsonArray> PreparePolls(IMongoDatabase db, BsonArray attachments)
    {
        var people = await Profiles(db, Polls.Voters(attachments).Select(id => id.AsString));
        return new BsonArray(attachments.Select(item => item is Doc doc ? PollView(doc, people) : item));
    }

    static IEnumerable<string> MessageProfiles(List<Doc> rows) =>
        rows.SelectMany(r => r.List("readBy").OfType<Doc>().Select(a => a.Text("id"))
            .Concat(r.List("reactions").OfType<Doc>().Select(a => a.Text("userId")))
            .Concat(Polls.Voters(r.List("attachments")).Select(v => v.AsString))
            .Concat(r.List("attachments").OfType<Doc>().Select(a => a.Text("ownerUserId")))
            .Append(r.Text("pinnedByUserId")).Append(r.Text("deletedByUserId"))
            .Append(r.Object("senderAvatar").Text("id")).Append(r.Text("subjectUserId"))
            .Append(r.Object("replyTo").Text("subjectUserId")).Append(r.Object("replyTo").Text("senderId")));

    static async Task<List<View>> Project(IMongoDatabase db, List<Doc> rows, Doc user, Doc room) =>
        RenderMessages(rows, user, room, await Profiles(db, MessageProfiles(rows), access: true));

    public static async Task<(View result, View chatEvent)> MessageDelivery(IMongoDatabase db, Doc message, Doc user, List<Doc> copies)
    {
        var ids = MessageProfiles([message]).Where(id => id.Length > 0).ToHashSet();
        var owners = copies.Select(c => c.Text("ownerUserId")).Where(id => id.Length > 0).ToHashSet();
        var members = owners.Union(copies.SelectMany(c => ChatAccess.ProfileStrings(c, "memberIds"))).ToHashSet();
        var people = await Profiles(db, ids.Concat(members).Append(user.Text("userId")), access: true);
        var room = new Doc("memberIds", new BsonArray(members));
        View Render(Doc viewer) => RenderMessages([message], viewer, room, people)[0];
        var affected = new HashSet<string>();
        foreach (var (id, person) in people)
            foreach (var peer in ChatAccess.BlockedIds(person))
            {
                if (ids.Contains(peer)) affected.Add(id);
                if (ids.Contains(id)) affected.Add(peer);
            }
        var chatEvent = Render(new Doc());
        chatEvent.Remove("mine");
        chatEvent["type"] = "message";
        chatEvent["chatId"] = message.Text("chatId");
        var views = affected.Where(id => members.Contains(id) && people.ContainsKey(id)).ToDictionary(id => id, id => Render(people[id]));
        if (views.Count > 0) chatEvent["viewerMessages"] = views;
        if (copies.FirstOrDefault().Text("channelType") == "contact") chatEvent["recipientIds"] = owners.ToDictionary(id => id, _ => true);
        return (Render(user), chatEvent);
    }

    static List<View> RenderMessages(List<Doc> rows, Doc user, Doc room, Dictionary<string, Doc> people)
    {
        var visibility = new Visibility(people, user, room);
        var uid = user.Text("userId");
        bool Hidden(string id) => id != "" && id != uid && visibility.Hidden(id);
        IEnumerable<Doc> Visible(Doc source, string key, string field) =>
            source.List(key).OfType<Doc>().Where(a => !Hidden(a.Text(field)));
        var items = new List<View>();
        foreach (var row in rows)
        {
            var sender = Icon(row.Object("senderAvatar"), people);
            var content = row.Text("deletedAtIso") == "" ? row : new Doc();
            var view = row.Strings("id clientId sentAtIso deletedAtIso deletedByUserId deletedByName");
            view["text"] = visibility.Notice(content.Text("text"), content.Text("subjectUserId"));
            foreach (var kv in content.Strings("editedAtIso pinnedAtIso pinnedByUserId")) view.Add(kv.Key, kv.Value);
            view["senderId"] = sender["id"];
            view["senderName"] = (string?)sender["gender"] == "deleted" ? "Deleted user" : row.Text("sender");
            view["senderInitials"] = sender["initials"];
            view["senderGender"] = sender["gender"];
            view["senderImageUrl"] = sender["imageUrl"];
            var authorId = row.Object("senderAvatar").Text("id");
            var restricted = Hidden(authorId);
            view["mine"] = authorId == uid;
            view["readBy"] = Visible(content, "readBy", "id").Select(a => Icon(a, people)).ToArray();
            var quote = content.Object("replyTo");
            var reply = quote.Text("id") != "" ? quote.Strings("id sender text") : null;
            if (reply != null)
            {
                reply["text"] = visibility.Notice(quote.Text("text"), quote.Text("subjectUserId"));
                var author = quote.Text("senderId");
                if (Hidden(author) && !visibility.Shared(author))
                    reply["sender"] = "";
            }
            view["replyTo"] = reply;
            view["reactions"] = Visible(content, "reactions", "userId").Select(a => ReactionView(a, people)).ToArray();
            view["attachments"] = restricted ? Array.Empty<object>() : Visible(content, "attachments", "ownerUserId")
                .Select(a => AttachmentText(a).Add("sizeBytes", a.GetValue("sizeBytes", BsonNull.Value)))
                .Select(a => BsonTypeMapper.MapToDotNetValue(PollView(a, people, Hidden))).ToArray();
            if (Hidden(content.Text("pinnedByUserId"))) view["pinnedByUserId"] = "";
            if (Hidden(row.Text("deletedByUserId"))) view["deletedByUserId"] = view["deletedByName"] = "";
            if (restricted)
            {
                view["clientId"] = view["senderId"] = "";
                if (!visibility.Shared(authorId))
                {
                    view["senderHidden"] = true;
                    view["senderName"] = view["senderInitials"] = view["senderGender"] = view["senderImageUrl"] = "";
                }
            }
            items.Add(view);
        }
        return items;
    }
    internal static Doc Increments(Doc chat, int delta)
    {
        var inc = new Doc { { "activities.chats", delta }, { "activities.chat.all", delta } };
        if (chat.Text("channelType") == "contact") inc.Add("activities.chat.contacts", delta);
        else if (chat.Text("channelType") is "appSupport" or "supportCase") inc.Add("activities.chat.appSupport", delta);
        return inc;
    }
    static string InboxOwner(Doc user)
    {
        var account = user.Text("accountUserId");
        return account == "" ? user.Text("userId") : account;
    }

    public static async Task<View?> Mark(HttpContext ctx, Doc user, Doc chat, List<Doc> rows, bool whole, string target = "", List<Doc>? copies = null)
    {
        var db = ctx.Db();
        var uid = user.Text("userId");
        var id = chat.Text("id");
        var gender = Gender(user.Text("gender"));
        var image = Image(user, gender);
        var initials = ChatInitials(user, user.Text("name") is { Length: > 0 } name ? name : uid);
        var reader = new Doc("id", uid).Add("initials", initials).Add("gender", gender);
        var ts = Iso();
        List<string> ids = [];
        var match = new Doc { { "chatId", id }, { "senderAvatar.id", new Doc("$ne", uid) }, { "messageReadByUserIds", new Doc("$ne", uid) }, { "deletedAtIso", new Doc("$in", new BsonArray { BsonNull.Value, "" }) } };
        var recipient = InboxOwner(user);
        var alerts = new Doc { { "recipientUserId", recipient }, { "hiddenByBlock", new Doc("$ne", true) }, { "kind", "chat-message" }, { "sourceType", "chat" }, { "sourceId", id }, { "readAtIso", BsonNull.Value } };
        var messages = db.Table("chatMessages");
        var update = new Doc("$addToSet", new Doc("readBy", reader).Add("messageReadByUserIds", uid));
        foreach (var row in rows)
        {
            var key = row.Text("id");
            if (key == "" || target != "" && key != target || row.Text("deletedAtIso") != ""
                || row.Object("senderAvatar").Text("id") == uid || row.List("messageReadByUserIds").Contains(uid)
                || row.List("readBy").OfType<Doc>().Any(a => a.Text("id") == uid)) continue;
            if (!whole)
            {
                var result = await messages.UpdateOneAsync(new Doc(match.Elements).Add("id", key), update);
                if (result.ModifiedCount == 0) continue;
                row["readBy"] = new BsonArray(row.List("readBy")) { reader };
                row["messageReadByUserIds"] = new BsonArray(row.List("messageReadByUserIds")) { uid };
            }
            ids.Add(key);
        }
        if (!whole)
        {
            if (ids.Count == 0) return null;
            alerts["payload.messageId"] = new Doc("$in", new BsonArray(ids));
        }
        var readUpdate = new Doc { { "readAtIso", ts }, { "updatedDate", ts }, { "updatedUser", new Doc("$literal", recipient) }, { "revision", new Doc("$add", new BsonArray { new Doc("$ifNull", new BsonArray { "$revision", 1 }), 1 }) } };
        PipelineDefinition<Doc, Doc> readPipe = new Doc[] { new("$set", readUpdate) };
        var changed = await db.Table("userNotifications").UpdateManyAsync(alerts, Builders<Doc>.Update.Pipeline(readPipe));
        if (changed.ModifiedCount > 0)
            await db.Table("users").UpdateOneAsync(new Doc("userId", recipient),
                new Doc("$inc", new Doc("activities.notifications", -changed.ModifiedCount)));
        var owner = chat.Text("ownerUserId") == uid;
        if (whole)
        {
            var previous = owner && chat.CountOf("unread") > 0;
            if (!previous && ids.Count == 0) return null;
            var seen = await messages.UpdateManyAsync(match, update);
            if (!previous && seen.ModifiedCount == 0) return null;
        }
        int left = 0;
        if (owner)
        {
            BsonValue remaining = whole ? new BsonInt32(0) : new Doc("$max", new BsonArray { 0, new Doc("$subtract", new BsonArray { "$unread", ids.Count }) });
            var revision = new Doc("$add", new BsonArray { new Doc("$max", new BsonArray { 1, "$revision" }), 1 });
            PipelineDefinition<Doc, Doc> pipeline = new Doc[] { new("$set", new Doc { { "revision", revision }, { "unread", remaining } }) };
            var filter = new Doc("ownerUserId", uid).Add("id", id).Add("archivedAtIso", BsonNull.Value).Add("unread", new Doc("$gt", 0));
            var prev = await db.Table("chats").FindOneAndUpdateAsync(filter, Builders<Doc>.Update.Pipeline(pipeline));
            if (prev != null)
            {
                var before = prev.CountOf("unread");
                left = whole ? 0 : Math.Max(0, before - ids.Count);
                await db.Table("users").UpdateOneAsync(new Doc("userId", uid), new Doc("$inc", Increments(prev, left - before)));
            }
        }
        var details = new View { { "messageIds", ids }, { "readAtIso", ts }, { "unread", left } };
        if (ids.Count > 0) await Publish(ctx, new View(details) { { "type", "read" }, { "chatId", id }, { "senderId", uid }, { "senderInitials", reader.Text("initials") }, { "senderGender", reader.Text("gender") }, { "senderImageUrl", image } }, copies ?? [chat]);
        return new View(details) { { "userId", uid }, { "userInitials", reader.Text("initials") }, { "userGender", reader.Text("gender") }, { "userImageUrl", image } };
    }
    static void ArchivedText(Doc row, string cutoff)
    {
        bool Visible(string value) => ChatInstant(value) is string at && string.CompareOrdinal(at, cutoff) <= 0;
        if (row.Text("deletedAtIso") != "" || row.Text("editedAtIso") == "" || Visible(row.Text("editedAtIso"))) return;
        var previous = row.List("previousText").OfType<Doc>().LastOrDefault(v =>
            Visible(v.Text("editedAtIso") is { Length: > 0 } time ? time : row.Text("sentAtIso")));
        row["text"] = previous == null ? "Message unavailable" : previous.Text("text");
        row["editedAtIso"] = previous.Text("editedAtIso");
    }

    public static async Task<View> History(HttpContext ctx, Doc user, string id, bool reading = false)
    {
        var db = ctx.Db();
        var (offset, size) = Bounds(ctx, 20);
        (var chat, var copies, _, user) = await ResolveRoom(db, user, id, history: true);
        var match = new Doc("chatId", chat.Text("id"));
        var cutoff = chat.Text("archivedAtIso");
        if (cutoff != "") match["sentAtIso"] = new Doc("$lte", cutoff);
        var target = ctx.Param("targetMessageId");
        var anchor = ReadCursor(ctx.Param("cursor"));
        var rows = db.Table("chatMessages");
        if (target != "")
        {
            var row = await rows.Find(new Doc(match.Elements).Add("id", target)).Project<Doc>(new Doc("sentAtIso", 1)).FirstOrDefaultAsync() ?? throw Reject(404);
            if (ctx.Param("cursor") == "")
            {
                var date = row.Text("sentAtIso");
                var query = new Doc(match.Elements) { { "$or", new BsonArray { new Doc("sentAtIso", new Doc("$gt", date)), new Doc { { "sentAtIso", date }, { "id", new Doc("$gt", target) } } } } };
                var newer = await rows.CountDocumentsAsync(query);
                if (newer >= size)
                {
                    var boundary = await rows.Find(query).Sort(new Doc { { "sentAtIso", 1 }, { "id", 1 } })
                        .Skip((int)(newer % size)).Project<Doc>(new Doc { { "_id", 0 }, { "id", 1 }, { "sentAtIso", 1 } }).FirstOrDefaultAsync();
                    if (boundary != null) anchor = new Anchor(boundary.Text("id"), boundary.Text("sentAtIso"));
                }
            }
        }
        var (items, total, next) = await Fetch(rows, match, Order, offset, size, anchor);
        if (ChatInstant(cutoff) is string end)
            foreach (var item in items) ArchivedText(item, end);
        var read = cutoff == "" && reading && items.Count > 0 ? await Mark(ctx, user, chat, items, offset == 0 && target == "" && string.IsNullOrEmpty(anchor?.at), target, copies) : null;
        var result = new View { { "items", await Project(db, items, user, chat) }, { "total", total }, { "nextCursor", next } };
        result["read"] = read;
        result["notificationUnread"] = await Inbox.Unread(db, InboxOwner(user));
        return result;
    }

    public static BsonValue PendingReply(Doc input) => input.Text("id") is { Length: > 0 } id
        ? new Doc { { "id", id }, { "sender", "" }, { "text", "" } } : BsonNull.Value;

    public static async Task<Doc> FinishReply(IMongoCollection<Doc> rows, Doc message, Doc input)
    {
        var id = message.Object("replyTo").Text("id");
        var source = await rows.Find(new Doc("chatId", message["chatId"]).Add("id", id))
            .Project<Doc>(new Doc { { "senderAvatar", 1 }, { "sender", 1 }, { "deletedAtIso", 1 }, { "subjectUserId", 1 }, { "text", 1 } })
            .FirstOrDefaultAsync();
        var unavailable = new Doc { { "id", id }, { "sender", "Deleted user" }, { "text", "Message unavailable" } };
        var reply = unavailable;
        if (source != null && source.Text("deletedAtIso") == "")
        {
            reply = source.Text("subjectUserId") is { Length: > 0 } subject
                ? new Doc { { "id", id }, { "subjectUserId", subject }, { "sender", "System" }, { "text", source.Text("text") } }
                : new Doc { { "id", id }, { "sender", source.Text("sender") }, { "text", input.Text("text") } };
            var author = source.Object("senderAvatar").Text("id");
            if (author != "") reply["senderId"] = author;
        }
        var filter = new Doc { { "_id", message["_id"] }, { "replyTo.id", id }, { "replyTo.sender", "" }, { "replyTo.text", "" } };
        var result = await rows.UpdateOneAsync(filter, new Doc("$set", new Doc("replyTo", reply)));
        return result.MatchedCount > 0 ? reply : unavailable;
    }

    public static Doc MessagePreview(Doc latest)
    {
        var deleted = latest.Text("deletedAtIso").Length > 0;
        var summary = deleted ? "Deleted a message" : latest.Text("text");
        if (summary.Length == 0 && latest.List("attachments").FirstOrDefault() is Doc first)
            summary = first.Text("type").ToLowerInvariant() switch
            {
                "image" => "Sent an image",
                "event" => "Shared an event",
                "asset" => "Shared an asset",
                "voice" => "Sent a voice clip",
                "poll" => "Created a poll",
                "link" => "Shared a link",
                _ => first.Text("title") is { Length: > 0 } title ? title : "Shared an attachment"
            };
        return new Doc
        {
            { "lastMessageId", latest.Text("id") },
            { "lastMessage", summary },
            { "lastSubjectUserId", !deleted && latest.Text("subjectUserId") is { Length: > 0 } subject ? new BsonString(subject) : BsonNull.Value },
            { "lastSenderId", latest.Object("senderAvatar").Text("id") },
            { "dateIso", latest.Text("sentAtIso") }
        };
    }

    public static async Task SaveChange(IMongoCollection<Doc> rows, Doc message, Doc change)
    {
        var match = new Doc("_id", message["_id"]).Add("chatId", message["chatId"]);
        foreach (var field in new[] { "editedAtIso", "deletedAtIso" })
            match[field] = message.Text(field) != "" ? message[field] : new Doc("$in", new BsonArray { BsonNull.Value, "" });
        if (message.GetValue("replyTo", BsonNull.Value) is Doc reply)
            match["replyTo.text"] = reply.GetValue("text", BsonNull.Value);
        try
        {
            var deleting = change.Contains("deletedAtIso");
            if (deleting)
                foreach (var key in new[] { "readBy", "messageReadByUserIds", "reactions", "messageReactionUserIds" })
                    change[key] = new BsonArray();
            var result = await rows.UpdateOneAsync(match, new Doc("$set", change));
            if (result.MatchedCount == 0) throw Reject(409);
            if (deleting)
            {
                await Purge.RedactReplies(rows, message);
                var archived = new Doc {
                    { "id", message["chatId"] }, { "archivedAtIso", new Doc("$ne", BsonNull.Value) },
                    { "lastMessageId", message["id"] }
                };
                await rows.Database.Table("chats").UpdateManyAsync(archived, Purge.HiddenPreview());
            }
        }
        catch (MongoException) { throw Reject(503); }
        message.Merge(change, true);
    }

    static Doc AttachmentText(Doc value)
    {
        var item = new Doc(value.Strings("id type title entityId assetType ownerUserId status unavailableReason subtitle description url previewUrl mimeType"));
        if (item.Text("status") != "unavailable") item["status"] = "available";
        return item;
    }

    static BsonArray NormalizeAttachments(Doc data)
    {
        if (data.GetValue("attachments", BsonNull.Value) is not (BsonNull or BsonArray)) throw Reject(400);
        var items = new BsonArray();
        foreach (var value in data.List("attachments").OfType<Doc>())
        {
            var item = AttachmentText(value);
            if (item.Text("type") == "" || (item.Text("title") == "" && item.Text("url") == "" && item.Text("previewUrl") == "")) continue;
            if (item.Text("id") == "") item["id"] = Guid.NewGuid().ToString();
            if (value.GetValue("sizeBytes", BsonNull.Value) is BsonInt32 or BsonInt64)
                item["sizeBytes"] = Math.Max(0L, value["sizeBytes"].ToInt64());
            items.Add(item);
        }
        return items;
    }

    static Doc AttachmentFields(BsonArray attachments)
    {
        var keys = attachments.OfType<Doc>()
            .Select(item => (Kind: item.Text("type").ToLowerInvariant(), Id: item.Text("entityId")))
            .Where(item => item.Kind != "" && item.Id != "")
            .Select(item => item.Kind + ":" + item.Id).Distinct();
        return new Doc("attachments", attachments).Add("messageAttachmentKeys", new BsonArray(keys))
            .Add("pollVoterUserIds", Polls.Voters(attachments, forIndex: true));
    }

    public static async Task<View> Write(HttpContext ctx, Doc user, string id, Doc data, string action = "send", string key = "", string client = "")
    {
        try { return await WriteMessage(ctx, user, id, data, action, key.Trim(), client.Trim()); }
        catch (MongoException) { throw Reject(503); }
    }

    static async Task EnsureOwners(IMongoDatabase db, List<Doc> copies, string actor, string id)
    {
        var members = copies.SelectMany(c => ChatAccess.ProfileStrings(c, "memberIds")).Prepend(actor)
            .Except(copies.Select(c => c.Text("ownerUserId"))).ToArray();
        foreach (var owner in members)
        {
            var count = await db.Table("chatMessages").CountDocumentsAsync(new Doc {
                { "chatId", id }, { "senderAvatar.id", new Doc("$ne", owner) }, { "readBy.id", new Doc("$ne", owner) }
            });
            var key = ChatAccess.RoomKey(owner, id);
            var copy = new Doc(copies[0].Elements) {
                ["_id"] = key["_id"], ["ownerUserId"] = owner, ["unread"] = (int)Math.Min(int.MaxValue, count)
            };
            await db.Table("chats").UpdateOneAsync(key, new Doc("$setOnInsert", copy), new UpdateOptions { IsUpsert = true });
            copies.Add(copy);
        }
    }

    public static Doc? MessageChange(Doc msg, string action, Doc data, BsonArray attachments,
        (string uid, string name, string initials, string gender) actor, string ts)
    {
        var (uid, name, initials, gender) = actor;
        if ((action is "edit" or "delete") && msg.Object("senderAvatar").Text("id") != uid) throw Reject(403);
        if (msg.Text("deletedAtIso") != "" && (action is "edit" or "attachments")) throw Reject(400);
        Doc change;
        switch (action)
        {
            case "edit":
                var content = data.Text("text");
                var original = msg.GetValue("text", "") is BsonString value ? value.Value : "";
                if (original == content) return null;
                var previous = new BsonArray(msg.List("previousText"));
                previous.Add(new Doc { { "text", original }, { "editedAtIso", msg.Text("editedAtIso") } });
                change = new Doc { { "text", content }, { "editedAtIso", ts }, { "previousText", previous } };
                break;
            case "delete":
                change = AttachmentFields(new BsonArray());
                change.AddRange(new Doc {
                    { "text", "" }, { "deletedAtIso", ts }, { "previousText", new BsonArray() },
                    { "deletedByUserId", uid }, { "deletedByName", name }, { "replyTo", BsonNull.Value },
                    { "editedAtIso", "" }, { "pinnedAtIso", "" }, { "pinnedByUserId", "" }
                }.Elements);
                break;
            case "pin": change = new Doc { { "pinnedAtIso", data.Flag("pinned") ? ts : "" }, { "pinnedByUserId", data.Flag("pinned") ? uid : "" } }; break;
            case "attachments":
                var merged = Polls.MergeVotes(msg.List("attachments"), attachments, uid);
                change = AttachmentFields(merged);
                break;
            case "reaction":
                var reactions = new BsonArray(msg.List("reactions").OfType<Doc>().Where(r => r.Text("userId") != uid));
                var emoji = data.Text("emoji");
                if (emoji != "") reactions.Add(new Doc {
                    { "userId", uid }, { "userName", name }, { "userInitials", initials },
                    { "userGender", gender }, { "emoji", emoji }, { "reactedAtIso", ts }
                });
                var ids = reactions.OfType<Doc>().Select(r => r.Text("userId")).Where(id => id != "").Distinct();
                change = new Doc("reactions", reactions).Add("messageReactionUserIds", new BsonArray(ids));
                break;
            default: throw Reject(404);
        }
        return change;
    }

    static async Task<View> WriteMessage(HttpContext ctx, Doc user, string id, Doc data, string action, string key, string client)
    {
        var db = ctx.Db();
        if (!Policy.ChatActions.TryGetValue(action, out var policy)) throw Reject(404);
        if (action != "send" && key == "") throw Reject(400);
        if (data.GetValue("pinned", BsonNull.Value) is not (BsonBoolean or BsonNull)
            || data.GetValue("text", BsonNull.Value) is not (BsonString or BsonNull)
            || data.GetValue("emoji", BsonNull.Value) is not (BsonString or BsonNull)) throw Reject(400);
        var content = data.Text("text");
        var attachments = NormalizeAttachments(data);
        if (content == "" && (action == "edit" || action == "send" && attachments.Count == 0)) throw Reject(400);
        var profileId = user.Text("userId");
        (var viewer, var copies, _, user) = await ResolveRoom(db, user, id, false, missingStatus: 403);
        var uid = user.Text("userId");
        id = viewer.Text("id");
        await Policy.Authorize(db, policy, uid, uid, id, "actorCanAccessChat");
        if (ctx.Param("userId") is { Length: > 0 } subject && subject != uid && subject != profileId) throw Reject(403);
        var ts = Iso();
        if (action is "send" or "attachments") attachments = await PreparePolls(db, attachments);
        var rows = db.Table("chatMessages");
        var name = user.Text("name") is { Length: > 0 } display ? display : uid;
        var initials = ChatInitials(user, name);
        var gender = Gender(user.Text("gender"));
        Doc msg;
        if (action == "send")
        {
            var members = ChatAccess.ProfileStrings(viewer, "memberIds").Distinct().ToArray();
            if (viewer.Text("channelType") == "contact" && !viewer.Flag("contactGroup") && members.Length == 2)
            {
                foreach (var peer in members)
                    if (peer != uid) await ApprovedPair(db, [uid, peer]);
            }
            await EnsureOwners(db, copies, uid, id);
            key = client == "" ? Guid.NewGuid().ToString() : NameUuid(uid + "\n" + client);
            msg = AttachmentFields(attachments);
            msg.AddRange(new Doc {
                { "_id", $"chat-message:{id}:{key}" }, { "chatId", id }, { "id", key }, { "clientId", client },
                { "sender", name }, { "senderAvatar", new Doc("id", uid).Add("initials", initials).Add("gender", gender) },
                { "text", content }, { "sentAtIso", ts }, { "time", ChatAccess.MessageTime(ts) },
                { "mine", false }, { "replyTo", PendingReply(data.Object("replyTo")) },
                { "reactions", new BsonArray() }, { "readBy", new BsonArray() }, { "messageReactionUserIds", new BsonArray() },
                { "messageSenderUserIds", new BsonArray { uid } }, { "messageReadByUserIds", new BsonArray() }
            }.Elements);
            try { await rows.InsertOneAsync(msg); }
            catch (MongoWriteException e) when (client != "" && e.WriteError?.Category == ServerErrorCategory.DuplicateKey)
            {
                var saved = await rows.Find(new Doc { { "_id", msg["_id"] }, { "senderAvatar.id", uid } }).FirstOrDefaultAsync() ?? throw Reject(503);
                return (await Project(db, [saved], user, viewer))[0];
            }
            if (msg["replyTo"].IsBsonDocument) msg["replyTo"] = await FinishReply(rows, msg, data.Object("replyTo"));
        }
        else
        {
            msg = await rows.Find(new Doc { { "chatId", id }, { "id", key } }).FirstOrDefaultAsync() ?? throw Reject(404);
            var change = MessageChange(msg, action, data, attachments, (uid, name, initials, gender), ts);
            if (change == null) return (await Project(db, [msg], user, viewer))[0];
            await SaveChange(rows, msg, change);
        }
        var latest = action == "send" ? msg : await rows.Find(new Doc("chatId", id)).Sort(Order).FirstOrDefaultAsync();
        var summary = latest == null ? null : MessagePreview(latest);
        List<WriteModel<Doc>> updates = [], counts = [];
        foreach (var copy in copies)
        {
            if (summary == null) break;
            var sender = copy.Text("ownerUserId") == uid;
            var set = new Doc(summary.Elements);
            var increment = new Doc("revision", 1);
            if (action == "send")
            {
                var previous = Math.Max(0, copy.CountOf("unread"));
                var delta = sender ? -previous : previous < int.MaxValue ? 1 : 0;
                if (sender) set["unread"] = 0;
                else if (delta != 0) increment["unread"] = 1;
                if (delta != 0) counts.Add(new UpdateOneModel<Doc>(new Doc("userId", copy["ownerUserId"]), new Doc("$inc", Increments(copy, delta))));
            }
            updates.Add(new UpdateOneModel<Doc>(new Doc("_id", copy["_id"]).Add("archivedAtIso", BsonNull.Value), new Doc { { "$set", set }, { "$inc", increment } }));
        }
        if (updates.Count > 0) await db.Table("chats").BulkWriteAsync(updates, new BulkWriteOptions { IsOrdered = false });
        if (counts.Count > 0) await db.Table("users").BulkWriteAsync(counts, new BulkWriteOptions { IsOrdered = false });
        var (result, chatEvent) = await MessageDelivery(db, msg, user, copies);
        await Publish(ctx, chatEvent);
        if (action == "send") await ChatAlerts.Notify(ctx, id, copies, chatEvent);
        return result;
    }
    public static void MapMessages(this WebApplication app)
    {
        const string path = Root + "/{id}/messages";
        app.MapGet(path, async (HttpContext ctx, string id) => Results.Json(await History(ctx, await Actor(ctx), id, true))).AddEndpointFilter(ReadChat);
        app.MapPost(path, async (HttpContext ctx, string id) => Results.Json(await Write(ctx, await Session.Identify(ctx), id, await ctx.Body(allowNull: true))));
        app.MapPost(path + "/{key}/{action}", async (HttpContext ctx, string id, string key, string action) =>
        {
            var actor = await Session.Identify(ctx);
            if (action == "send") throw Reject(404);
            return Results.Json(await Write(ctx, actor, id, action == "delete" ? new Doc() : await ctx.Body(allowNull: true), action, key));
        });
    }
}
