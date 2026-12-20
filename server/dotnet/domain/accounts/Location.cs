using System.Globalization;
namespace MyScoutee;

public static class Location
{
    public static readonly bool Gate = !Env("AUTH_REGION_SECURITY_ENABLED").Equals("false", StringComparison.OrdinalIgnoreCase);
    public readonly record struct Point(double Lon, double Lat)
    {
        public bool Valid => Math.Abs(Lon) <= 180 && Math.Abs(Lat) <= 90;
        public static Point? From(Doc location)
        {
            if (location.GetValue("longitude", BsonNull.Value) is not { IsNumeric: true } lon || location.GetValue("latitude", BsonNull.Value) is not { IsNumeric: true } lat) return null;
            var point = new Point(lon.ToDouble(), lat.ToDouble());
            return point.Valid ? point : null;
        }
    }
    public static async Task<Dictionary<Point, string>> Partitions(IMongoDatabase db, Point[] points, CancellationToken cancel)
    {
        Dictionary<Point, string> regions = [];
        for (int start = 0; start < points.Length; start += 128)
        {
            var pipeline = new BsonArray();
            for (int i = start; i < Math.Min(start + 128, points.Length); i++)
            {
                var p = points[i];
                var geo = new Doc { { "type", "Point" }, { "coordinates", new BsonArray { p.Lon, p.Lat } } };
                var branch = new BsonArray {
                    new Doc("$match",new Doc("geometry",new Doc("$geoIntersects",new Doc("$geometry",geo)))),
                    new Doc("$sort",new Doc("specificity",-1)),new Doc("$limit",1),
                    new Doc("$project",new Doc{{"_id",0},{"partitionKey",1},{"index",new Doc("$literal",i)}})
                };
                if (i == start) pipeline = branch;
                else pipeline.Add(new Doc("$unionWith", new Doc { { "coll", "countryPartitions" }, { "pipeline", branch } }));
            }
            var rows = await db.Table("countryPartitions").Aggregate<Doc>(pipeline.Cast<Doc>().ToArray()).ToListAsync(cancel);
            foreach (var row in rows) regions[points[row["index"].AsInt32]] = row.Text("partitionKey");
        }
        return regions;
    }
    static async Task<IResult> Eligibility(HttpContext ctx)
    {
        var lat = ctx.Param("latitude");
        var lon = ctx.Param("longitude");
        var requested = lat != "" || lon != "";
        string? key = null, error = null;
        if (requested)
        {
            if (!double.TryParse(lat, NumberStyles.Float, CultureInfo.InvariantCulture, out var a) || !double.TryParse(lon, NumberStyles.Float, CultureInfo.InvariantCulture, out var b)) throw Reject(400);
            var point = new Point(b, a);
            if (!point.Valid) throw Reject(400);
            if (Gate)
            {
                key = (await Partitions(ctx.Db(), [point], ctx.RequestAborted)).GetValueOrDefault(point);
                if (string.IsNullOrEmpty(key)) error = await Catalog.Message(ctx, "account.login.region.unavailable");
            }
        }
        return Results.Json(new { eligible = !Gate || !string.IsNullOrEmpty(key), partitionKey = key, message = error, securityGateEnabled = Gate, locationRequired = Gate && !requested });
    }

    const string Fields = "name city initials gender statusText status profileStatus deletedAtIso";
    static readonly Doc Projection = new Doc((Fields + " age images userId operator hostTier locationCoordinates completion profileFormVersion").Split(' ').Select(key => new BsonElement(key, 1))).Add("_id", 0);
    static async Task<IResult> DemoUsers(HttpContext ctx)
    {
        var db = ctx.Databases().Demo;
        var role = ctx.Param("role").ToLowerInvariant();
        var member = role is not ("operator" or "admin");
        var limit = ctx.Param("limit") == "" ? int.MaxValue : Math.Clamp(ctx.Number("limit", 1), 1, 500);
        var options = new FindOptions<Doc> { Projection = Projection, Sort = new Doc { { "name", 1 }, { "userId", 1 } }, Collation = new Collation("en", strength: CollationStrength.Secondary) };
        using var cursor = await db.Table("users").FindAsync(new Doc("workspaceGroupId", BsonNull.Value), options, ctx.RequestAborted);
        List<(View View, Point? Point)> users = [];
        HashSet<Point> points = [];
        while (users.Count < limit && await cursor.MoveNextAsync(ctx.RequestAborted))
        {
            foreach (var row in cursor.Current)
            {
                var id = row.Text("userId");
                if (id == "" || row.Text("profileStatus") == "onboarding") continue;
                var admin = id.StartsWith("admin-demo-", StringComparison.Ordinal) || row.Text("hostTier").Equals("admin", StringComparison.OrdinalIgnoreCase);
                var op = row.Flag("operator");
                if (!(role == "admin" ? admin : role == "operator" ? op : !admin && !op)) continue;
                var image = row.List("images").OfType<BsonString>().Select(s => s.Value.Trim()).FirstOrDefault(s => s != "") ?? "";
                if (image.EndsWith("/large.webp", StringComparison.Ordinal)) image = image[..^11] + "/small.webp";
                var location = row.Value("locationCoordinates");
                if (row.Text("name") == "" && row.Value("age") == null && location == null && image == "") continue;
                var point = Point.From(row.Object("locationCoordinates"));
                if (member && Gate && point.HasValue) points.Add(point.Value);
                var view = row.Strings(Fields);
                view["id"] = id;
                view["avatarUrl"] = image;
                view["locationCoordinates"] = location;
                view["completion"] = row.CountOf("completion");
                view["profileFormVersion"] = row.CountOf("profileFormVersion");
                users.Add((view, point));
                if (users.Count == limit) break;
            }
        }
        var regions = await Partitions(db, [.. points], ctx.RequestAborted);
        foreach (var (view, point) in users) view["locationRequired"] = member && (!point.HasValue || Gate && string.IsNullOrEmpty(regions.GetValueOrDefault(point.Value)));
        return Results.Json(users.Select(u => u.View));
    }
    public static void MapLocation(this WebApplication app)
    {
        app.MapGet("/auth/eligibility", (Func<HttpContext, Task<IResult>>)Eligibility);
        app.MapGet("/auth/demo-users", (Func<HttpContext, Task<IResult>>)DemoUsers);
    }
}
