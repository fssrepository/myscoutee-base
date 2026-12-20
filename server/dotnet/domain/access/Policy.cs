using System.Globalization;
namespace MyScoutee;

static class Policy
{
    public static readonly Dictionary<string, string> ChatActions = new() { { "send", "chat.message.create" }, { "edit", "chat.message.edit" }, { "delete", "chat.message.delete" }, { "pin", "chat.message.pin" }, { "reaction", "chat.reaction.manage" }, { "attachments", "chat.attachment.add" } };
    public static async Task Authorize(IMongoDatabase db, string key, string actor, string subject, string resource, string? fact = null)
    {
        if (key == "" || subject == "" || resource == "") throw Reject(403);
        var filter = new Doc{{"resourceId",resource},{"subjectUserId",subject},{"$expr",new Doc("$and",new BsonArray{
       new Doc("$eq",new BsonArray{"$permission","$$permission"}),new Doc("$eq",new BsonArray{"$resourceType","$$type"})})}};
        var lookup = new Doc{{"from","accessGrants"},{"let",new Doc{{"permission","$permission"},{"type","$resourceType"}}},{"as","grants"},
        {"pipeline",new BsonArray{new Doc("$match",filter),new Doc("$project",new Doc{{"effect",1},{"expiresAtIso",1}})}}};
        PipelineDefinition<Doc, Doc> pipeline = new Doc[] { new("$match", new Doc("policyKey", key)), new("$limit", 1), new("$lookup", lookup) };
        using var cursor = await db.Table("accessPolicyDefinitions").AggregateAsync(pipeline);
        var p = await cursor.FirstOrDefaultAsync();
        if (p == null || p.Text("permission") == "" || p.Text("resourceType") == "" || p.Text("status").ToLowerInvariant() is "inactive" or "disabled" or "d") throw Reject(403);
        var effects = new HashSet<string>();
        var now = DateTimeOffset.UtcNow;
        foreach (var g in p.List("grants").OfType<Doc>())
        {
            if (g.Text("expiresAtIso") is { Length: > 0 } expiry && (!DateTimeOffset.TryParse(expiry, CultureInfo.InvariantCulture, DateTimeStyles.RoundtripKind, out var ts) || ts < now)) continue;
            effects.Add(g.Text("effect").ToLowerInvariant());
        }
        Dictionary<string, bool> checks = new(){{"actorMatchesSubject",actor==subject},{"actorDiffersFromSubject",actor!=""&&actor!=subject},
       {"noExplicitDeny",!effects.Contains("deny")},{"explicitAllow",effects.Contains("allow")&&!effects.Contains("deny")}};
        if (fact != null) checks.Add(fact, true);
        var choices = p.List("anyOf");
        if (p.List("required").Any(k => !k.IsString || !checks.GetValueOrDefault(k.AsString)) ||
           choices.Any(k => !k.IsString || !checks.ContainsKey(k.AsString)) || choices.Count != 0 && !choices.Any(k => checks[k.AsString])) throw Reject(403);
    }
}
