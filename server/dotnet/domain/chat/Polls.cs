using System.Text.Json;
using System.Text.Json.Nodes;

namespace MyScoutee;

public static class Polls
{
    static string Text(JsonNode? value) => value is JsonValue field && field.TryGetValue<string>(out var s) ? s.Trim() : "";

    static Doc Options(Doc item, Func<JsonArray, string, JsonArray?> visit)
    {
        if (!item.Text("type").Equals("poll", StringComparison.OrdinalIgnoreCase)) return item;
        JsonNode? poll;
        try { poll = JsonNode.Parse(item.Text("description")); }
        catch (JsonException) { return item; }
        if (poll is not JsonObject root || root["options"] is not JsonArray options) return item;
        var changed = false;
        foreach (var option in options.OfType<JsonObject>())
        {
            var next = visit(option["votes"] as JsonArray ?? [], Text(option["id"]));
            if (next == null) continue;
            option["votes"] = next;
            changed = true;
        }
        if (!changed) return item;
        var copy = new Doc(item.Elements);
        copy["description"] = root.ToJsonString();
        return copy;
    }

    public static BsonArray Voters(BsonArray items)
    {
        var ids = new HashSet<string>();
        foreach (var item in items.OfType<Doc>())
            Options(item, (votes, _) => {
                foreach (var vote in votes.OfType<JsonObject>())
                {
                    var id = Text(vote["userId"]);
                    if (id.Length > 0) ids.Add(id);
                }
                return null;
            });
        return new BsonArray(ids);
    }

    static JsonArray? Remove(JsonArray votes, Func<string, bool> hidden)
    {
        var count = votes.Count;
        for (var i = count - 1; i >= 0; i--)
            if (votes[i] is JsonObject vote && hidden(Text(vote["userId"]))) votes.RemoveAt(i);
        return votes.Count != count ? votes : null;
    }

    public static Doc RemoveVotes(Doc item, Func<string, bool> hidden) =>
        Options(item, (votes, _) => Remove(votes, hidden));

    static Doc UpdateVote(Doc stored, Doc submitted, string actor)
    {
        string choice = "";
        JsonObject? selected = null;
        Options(submitted, (votes, id) => {
            foreach (var vote in votes.OfType<JsonObject>())
                if (Text(vote["userId"]) == actor) (choice, selected) = (id, vote);
            return null;
        });
        return Options(stored, (votes, id) => {
            var changed = Remove(votes, uid => uid == actor);
            if (choice == "" || choice != id) return changed;
            votes.Add(selected!.DeepClone());
            return votes;
        });
    }

    public static BsonArray MergeVotes(BsonArray stored, BsonArray submitted, string actor)
    {
        var items = new BsonArray(stored);
        bool matched = false;
        foreach (var poll in submitted.OfType<Doc>().Where(a => a.Text("type") == "poll"))
        {
            for (int i = 0; i < items.Count; i++)
            {
                if (items[i] is not Doc item || item.Text("type") != "poll" || item.Text("id") != poll.Text("id")) continue;
                items[i] = UpdateVote(item, poll, actor);
                matched = true;
                break;
            }
        }
        return matched ? items : submitted;
    }
}
