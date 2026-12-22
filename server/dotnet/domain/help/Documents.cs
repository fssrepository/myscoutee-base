namespace MyScoutee;

public static class Documents
{
    static readonly HashSet<string> Wide = new("affinity-network activity-event-entry activity-event-actions activity-event-hosting activity-chat-message-window contacts-list contacts-card contacts-private-methods assets-entry assets-card assets-editor assets-requests assets-scope event-editor-main event-editor-subevents".Split(' '));
    static readonly Dictionary<string, string> Icons = new() { { "help", "help_outline" }, { "privacy", "policy" }, { "terms", "rule" }, { "explanation", "tips_and_updates" } };
    public static string Language(HttpContext ctx, string? accept = null)
    {
        foreach (var raw in (accept ?? ctx.Header("Accept-Language")).Split(',').Prepend(ctx.Param("lang")))
        {
            var lang = raw.Trim().ToLowerInvariant().Split(';', '-')[0];
            if (lang is "en" or "hu") return lang;
        }
        return "en";
    }
    static string Title(string kind) => char.ToUpperInvariant(kind[0]) + kind[1..];
    static object Section(Doc s, string kind)
    {
        var id = s.Text("id");
        var panelSpan = s.Text("panelSpan").ToLowerInvariant() switch
        {
            "span-1" or "compact" or "single" or "one" or "1" => "span-1",
            "span-2" or "wide" or "double" or "two" or "2" => "span-2",
            "span-3" or "full" or "row" or "all" or "3" => "span-3",
            _ => Wide.Contains(id) ? "span-2" : "span-1"
        };
        return new
        {
            id,
            panelSpan,
            icon = s.Text("icon") is { Length: > 0 } icon ? icon : Icons[kind],
            title = s.Text("title") is { Length: > 0 } title ? title : Title(kind) + " section",
            blurb = s.Text("blurb"),
            contentHtml = s.Text("contentHtml"),
            imageUrls = s.List("imageUrls").OfType<BsonString>().Select(v => v.Value.Trim()).Where(v => v != "").Distinct().Take(8).ToArray(),
            optional = kind == "privacy" && s.Flag("optional"),
            guideStepId = kind == "explanation" ? s.Text("guideStepId") : null
        };
    }
    public static object Revision(Doc doc, string kind, string lang, string key)
    {
        var version = doc.CountOf("version");
        var color = doc.Text("headerColor");
        return new
        {
            id = doc.Id(),
            documentKind = kind,
            contextKey = key,
            lang,
            languageLabel = lang == "hu" ? "Magyar" : "English",
            version,
            title = doc.Text("title") is { Length: > 0 } t ? t : $"{Title(kind)} revision v{version}",
            summary = doc.Text("summary"),
            description = doc.Text("description"),
            headerColor = color is "blue" or "green" or "rose" or "violet" or "slate" ? color : "amber",
            presentation = kind == "explanation" && doc.Text("presentation") == "tour" ? "tour" : "document",
            sections = doc.List("sections").OfType<Doc>().Select(s => Section(s, kind)).ToArray(),
            active = doc.Flag("active"),
            createdAtIso = doc.Text("createdDate"),
            createdByUserId = doc.Text("createdUser"),
            updatedAtIso = doc.Text("updatedDate"),
            updatedByUserId = doc.Text("updatedUser"),
            isSystem = doc.Flag("isSystem")
        };
    }

    public static void MapDocuments(this WebApplication app)
    {
        foreach (var kind in Icons.Keys) app.MapGet("/" + kind + "/active", async (HttpContext ctx) =>
        {
            var db = ctx.Db();
            var lang = Language(ctx);
            var key = kind == "explanation" ? ctx.Param("contextKey") : "";
            var query = new Doc { { "baseGroupId", BsonNull.Value }, { "documentType", kind }, { "lang", lang }, { "active", true } };
            object? activeRevision = null;
            object[] guideFields = [];
            if (key != "")
            {
                query.Add("contextKey", key);
                var fields = new Doc { { "_id", 0 }, { "id", 1 }, { "screenKey", 1 }, { "group", 1 }, { "i18nKey", 1 }, { "order", 1 } };
                var rows = await db.Table("helpCenterGuideFields").Find(new Doc("screenKey", key)).Sort(new Doc("order", 1)).Project<Doc>(fields).ToListAsync(ctx.RequestAborted);
                guideFields = rows.Select(BsonTypeMapper.MapToDotNetValue).ToArray();
            }
            if (kind != "explanation" || key != "")
            {
                var doc = await db.Table("helpCenterRevisions").Find(query).Sort(new Doc("version", -1)).FirstOrDefaultAsync(ctx.RequestAborted);
                if (doc != null) activeRevision = Revision(doc, kind, lang, key);
            }
            return Results.Json(new { activeRevision, revisions = activeRevision == null ? Array.Empty<object>() : [activeRevision], auditTrail = Array.Empty<object>(), availableLanguages = Array.Empty<string>(), guideFields });
        });
    }
}
