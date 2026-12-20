using System.Globalization;
namespace MyScoutee;

public static class Editor
{
    static async Task Check(HttpContext ctx, Doc user, string id)
    {
        if (id == "" || user.Text("userId") != id) throw Reject(403);
        if (!ctx.IsDemo()) await Policy.Authorize(ctx.Db(), "user.profile.edit", id, id, id);
    }

    static BsonValue Partition(Doc user, string? key)
    {
        if (!string.IsNullOrEmpty(key)) return key;
        if (user.Text("partitionKey") is { Length: > 0 } value) return value;
        if (user.List("images").OfType<BsonString>().Any(img => img.Value.Contains("randomuser.me/"))) return "country:hu";
        return BsonNull.Value;
    }

    static Doc Position(Location.Point p) => new() { { "latitude", p.Lat }, { "longitude", p.Lon } };

    static async Task Pending(HttpContext ctx, Doc user)
    {
        var lat = ctx.Param("latitude");
        var lon = ctx.Param("longitude");
        if (lat == "" && lon == "") return;
        if (!double.TryParse(lat, NumberStyles.Float, CultureInfo.InvariantCulture, out var a) || !double.TryParse(lon, NumberStyles.Float, CultureInfo.InvariantCulture, out var b)) throw Reject(400);
        var p = new Location.Point(b, a);
        if (!p.Valid) throw Reject(400);
        await Check(ctx, user, user.Text("userId"));
        var users = ctx.Db().Table("users");
        var parent = user.Text("accountUserId");
        var account = parent == "" ? user : await users.Find(new Doc("userId", parent)).FirstOrDefaultAsync(ctx.RequestAborted) ?? throw Reject(404);
        var key = (await Location.Partitions(ctx.Db(), [p], ctx.RequestAborted)).GetValueOrDefault(p);
        if (Location.Gate && string.IsNullOrEmpty(key))
        {
            if (account.GetValue("locationCoordinates", BsonNull.Value).IsBsonNull) throw Reject(403);
            return;
        }
        foreach (var target in parent == "" ? new[] { user } : new[] { account, user })
        {
            var fields = new Doc { { "locationCoordinates", Position(p) }, { "partitionKey", Partition(target, key) } };
            await users.UpdateOneAsync(new Doc("userId", target["userId"]), new Doc("$set", fields), cancellationToken: ctx.RequestAborted);
            target.Merge(fields, true);
        }
    }

    static Doc State(Doc user, Doc data)
    {
        var requested = data.Text("profileStatus");
        var prior = user.Text("previousProfileStatus");
        if (requested == "deleted") prior = data.Text("previousProfileStatus") is { Length: > 0 } value ? value : Profile.StatusOf(user);
        else if (user.Text("status") == "D") prior = "";
        var status = requested switch
        {
            "public" or "onboarding" => "A",
            "inactive" => "I",
            "friends only" => "F",
            "host only" => "H",
            "deleted" => "D",
            "blocked" => "B",
            _ => user.Text("status") is { Length: > 0 } code ? code : "A"
        };
        var next = Profile.StatusOf(new Doc { { "status", status }, { "profileStatus", requested } });
        BsonValue deleted = BsonNull.Value;
        if (next is "onboarding" or "deleted")
        {
            var date = data.Text("deletedAtIso");
            if (date == "") date = user.Text("deletedAtIso");
            if (date != "") deleted = date;
            else if (next == "onboarding") deleted = Iso();
        }
        return new Doc { { "status", status }, { "profileStatus", next }, { "previousProfileStatus", prior }, { "deletedAtIso", deleted }, { "accountPurgePendingCounterTracked", !deleted.IsBsonNull } };
    }

    static async Task<Doc> Changes(HttpContext ctx, Doc user, Doc data)
    {
        var fields = State(user, data);
        foreach (var k in new[] { "name", "city", "initials", "gender", "headline", "about" })
        {
            var v = data.GetValue(k, BsonNull.Value);
            if ((k == "headline" || k == "about") && v.IsBsonNull) continue;
            fields[k] = v is BsonString s ? s.Value : "";
        }
        fields["operator"] = user.Flag("operator");
        fields["images"] = new BsonArray(data.List("images").OfType<BsonString>().Select(s => s.Value.Trim()).Where(v => v.Length > 0));
        var email = user.Text("email").ToLowerInvariant();
        if (email != "" && user.GetValue("workspaceGroupId", BsonNull.Value).IsBsonNull)
        {
            if (await ctx.Db().Table("users").Find(new Doc { { "email", email }, { "userId", new Doc("$ne", user["userId"]) } }).AnyAsync(ctx.RequestAborted)) throw Reject(409);
            fields["email"] = email;
        }
        fields["locationCoordinates"] = BsonNull.Value;
        string? key = null;
        if (!data.GetValue("locationCoordinates", BsonNull.Value).IsBsonNull)
        {
            var p = Location.Point.From(data.Object("locationCoordinates")) ?? throw Reject(400);
            key = (await Location.Partitions(ctx.Db(), [p], ctx.RequestAborted)).GetValueOrDefault(p);
            if (Location.Gate && string.IsNullOrEmpty(key) && !(user.Text("partitionKey") != "" && Location.Point.From(user.Object("locationCoordinates")) == p)) throw Reject(403);
            fields["locationCoordinates"] = Position(p);
        }
        fields["partitionKey"] = Partition(user, key);
        return fields;
    }

    static async Task<IResult> Save(HttpContext ctx)
    {
        var user = await Session.Identify(ctx);
        var data = await ctx.Body();
        if (ctx.Request.Path == "/auth/me/profile-ext") data = data.Object("profile");
        var id = data.Text("id");
        if (id == "") return Results.Ok();
        await Check(ctx, user, id);
        var fields = await Changes(ctx, user, data);
        Doc stored;
        try
        {
            stored = await ctx.Db().Table("users").FindOneAndUpdateAsync(new Doc("userId", id), new Doc("$set", fields), new FindOneAndUpdateOptions<Doc> { ReturnDocument = ReturnDocument.After }, ctx.RequestAborted) ?? throw Reject(404);
        }
        catch (MongoCommandException error) when (error.Code == 11000) { throw Reject(409); }
        var delta = Convert.ToInt32(fields.Flag("accountPurgePendingCounterTracked")) - Convert.ToInt32(user.Flag("accountPurgePendingCounterTracked"));
        if (delta != 0) await Lifecycle.AdjustPending(ctx.Db(), delta, Iso());
        stored["admin"] = false;
        var view = Profile.Project(stored);
        view.Remove("counterOverrides");
        return Results.Json(view);
    }

    public static void MapEditor(this WebApplication app)
    {
        app.MapGet("/auth/me/profile-ext", async (HttpContext ctx) =>
        {
            var user = await Session.Identify(ctx);
            await Pending(ctx, user);
            ctx.Response.Headers.CacheControl = "no-store";
            var profile = Profile.Project(user);
            profile.Remove("counterOverrides");
            return Results.Json(new { profileExt = new { profile }, counterOverrides = profile["activities"] });
        });
        app.MapPatch("/auth/me/profile", async (HttpContext ctx) =>
        {
            var user = await Session.Identify(ctx);
            var data = await ctx.Body();
            var id = data.Text("id");
            if (id == "" || data.Text("interfaceMode") is not ("lite" or "advanced")) throw Reject(400);
            await Check(ctx, user, id);
            await ctx.Db().Table("users").UpdateOneAsync(new Doc("userId", id), new Doc("$set", new Doc("interfaceMode", data["interfaceMode"])), cancellationToken: ctx.RequestAborted);
            return Results.Ok();
        });
        app.MapPost("/auth/me/profile", (Func<HttpContext, Task<IResult>>)Save);
        app.MapPost("/auth/me/profile-ext", (Func<HttpContext, Task<IResult>>)Save);
    }
}
