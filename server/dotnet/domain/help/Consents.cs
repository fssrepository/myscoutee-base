namespace MyScoutee;

public static class Consents
{
    static async Task<IResult> Consent(HttpContext ctx)
    {
        var actor = await Session.Identify(ctx);
        var save = HttpMethods.IsPost(ctx.Request.Method);
        var data = save ? await ctx.Body() : new Doc { { "userId", ctx.Param("userId") }, { "revisionId", ctx.Param("revisionId") } };
        var uid = data.Text("userId");
        var rid = data.Text("revisionId");
        if (uid == "" || rid == "") throw Reject(400);
        if (uid != actor.Text("userId")) throw Reject(403);
        if (!save) ctx.Number("revisionVersion", 1);
        var db = ctx.Db();
        if (save && !ctx.IsDemo()) await Policy.Authorize(db, "privacy.consent.submit", uid, uid, uid);
        var rows = db.Table("privacyConsents");
        var match = new Doc { { "userId", uid }, { "revisionId", rid } };
        var row = await rows.Find(match).FirstOrDefaultAsync();
        if (save)
        {
            var revision = await db.Table("helpCenterRevisions").Find(new Doc { { "_id", rid }, { "documentType", "privacy" } })
               .Project<Doc>(new Doc { { "version", 1 }, { "sections.id", 1 }, { "sections.optional", 1 } }).FirstOrDefaultAsync();
            if (revision == null) throw Reject(404);
            var allowed = revision.List("sections").OfType<Doc>().Where(s => s.Flag("optional")).Select(s => s.Text("id")).ToHashSet();
            if (data.GetValue("approvedOptionalSectionIds", BsonNull.Value) is not (BsonNull or BsonArray) || data.List("approvedOptionalSectionIds").Any(v => !v.IsString)) throw Reject(400);
            var ids = data.List("approvedOptionalSectionIds").Select(v => v.AsString.Trim()).Where(allowed.Contains).Distinct().Order(StringComparer.Ordinal);
            var version = Math.Max(1, revision.CountOf("version"));
            var ts = Iso();
            var accepted = row.CountOf("revisionVersion") >= version && row.Text("acceptedAtIso") != "" ? row.Text("acceptedAtIso") : ts;
            row = match.Add("_id", row?["_id"] ?? new BsonObjectId(ObjectId.GenerateNewId())).Add("revisionVersion", version).Add("approvedOptionalSectionIds", new BsonArray(ids))
                .Add("acceptedAtIso", accepted).Add("updatedAtIso", ts).Add("source", data.Text("source") == "entry" ? "entry" : "settings");
            await rows.ReplaceOneAsync(new Doc("_id", row["_id"]), row, new ReplaceOptions { IsUpsert = true });
        }
        else row ??= await rows.Find(new Doc("userId", uid)).Sort(new Doc("updatedAtIso", -1)).FirstOrDefaultAsync();
        if (row == null) return Results.Ok();
        return Results.Json(new
        {
            id = row.Id(),
            userId = uid,
            revisionId = row.Text("revisionId"),
            revisionVersion = Math.Max(1, row.CountOf("revisionVersion")),
            approvedOptionalSectionIds = row.List("approvedOptionalSectionIds").OfType<BsonString>().Select(v => v.Value).Distinct().Order(StringComparer.Ordinal),
            acceptedAtIso = row.Text("acceptedAtIso"),
            updatedAtIso = row.Text("updatedAtIso"),
            source = row.Text("source") == "entry" ? "entry" : "settings"
        });
    }
    public static void MapConsents(this WebApplication app) => app.MapMethods("/privacy/consents", ["GET", "POST"], (Func<HttpContext, Task<IResult>>)Consent);
}
