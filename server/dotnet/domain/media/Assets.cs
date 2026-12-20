using Amazon.S3;
using Amazon.S3.Model;
using System.Net;
using System.Text.RegularExpressions;

namespace MyScoutee;

public static partial class Assets
{
    const int MaxBytes = 10 << 20;
    static readonly string[] PublicPrefixes = ["public/demo/", "public/branding/", "images/demo-profiles/", "images/demo-assets/", "images/demo-events/", "images/system/", "payment-cards/", "seeded-help/"];
    static readonly Dictionary<string, string[]> Types = new()
    {
        ["documents"] = ["application/pdf", "text/plain", "text/csv", "application/msword", "application/vnd.ms-excel", "application/vnd.openxmlformats-officedocument.wordprocessingml.document", "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet", "application/vnd.oasis.opendocument.text", "application/vnd.oasis.opendocument.spreadsheet"],
        ["images"] = ["image/jpeg", "image/png", "image/webp", "image/gif"],
        ["audio"] = ["audio/mpeg", "audio/mp4", "audio/aac", "audio/ogg", "audio/webm", "audio/wav", "audio/x-wav"]
    };
    static readonly string Bucket = Env("MEDIA_BUCKET", "myscoutee-media");
    static readonly Lazy<AmazonS3Client> Client = new(() =>
    {
        var fallback = Production ? "" : "minioadmin";
        var access = Env("MEDIA_OBJECT_STORE_ACCESS_KEY", Env("MINIO_ROOT_USER", fallback));
        var secret = Env("MEDIA_OBJECT_STORE_SECRET_KEY", Env("MINIO_ROOT_PASSWORD", fallback));
        if (access == "" || secret == "" || Env("MEDIA_ENABLED").Equals("false", StringComparison.OrdinalIgnoreCase)) throw Reject(503);
        return new AmazonS3Client(access, secret, new AmazonS3Config
        {
            ServiceURL = Env("MEDIA_OBJECT_STORE_ENDPOINT", Production ? "http://minio:9000" : "http://localhost:9000"),
            AuthenticationRegion = Env("MEDIA_OBJECT_STORE_REGION", "eu-central-1"),
            ForcePathStyle = !Env("MEDIA_OBJECT_STORE_PATH_STYLE").Equals("false", StringComparison.OrdinalIgnoreCase)
        });
    });
    internal static string Segment(string s) => Regex.Replace(s.Trim(), @"[^a-zA-Z0-9._-]+", "-").Trim('-');
    static bool Public(string key) => PublicPrefixes.Any(p => key.StartsWith(p, StringComparison.Ordinal));
    static string Encode(string key) => Uri.EscapeDataString(key).Replace("%2F", "/");
    static string Url(string key) => (Public(key) ? "/media/public?key=" : "/api/media/private?key=") + Encode(key);
    internal static void Validate(string key)
    {
        if (string.IsNullOrWhiteSpace(key) || key.Length > 2048 || key.Any(c => c < 32 || c == 127 || c == '\\') || key.Split('/').Any(s => s is "" or "." or "..")) throw Reject(400);
    }
    static async Task<bool> Visible(IMongoDatabase db, Doc user, string key)
    {
        if (Public(key)) return true;
        var parts = (key.StartsWith("private/", StringComparison.Ordinal) ? key[8..] : key).Split('/');
        if (parts.Length < 4 || !Types.ContainsKey(parts[0])) return false;
        var owner = parts[1];
        var uid = user.Text("userId");
        if (owner == Segment(uid)) return true;
        if (parts[0] == "images" && (parts[2] == owner || parts[2] == "profile-onboarding"))
        {
            var person = await db.Table("users").Find(new Doc("userId", owner)).Project<Doc>(new Doc("profileStatus", 1)).FirstOrDefaultAsync();
            var status = person.Text("profileStatus").ToLowerInvariant();
            if (status != "friends only") return status == "public";
            var (first, second) = string.CompareOrdinal(owner, uid) <= 0 ? (owner, uid) : (uid, owner);
            return await db.Table("userFriendships").Find(new Doc("_id", first.Length + ":" + first + second)).AnyAsync();
        }
        HashSet<string> keys = [key];
        if (parts[0] == "images") foreach (var label in new[] { "original", "small.webp", "medium.webp", "large.webp" }) keys.Add(key[..(key.LastIndexOf('/') + 1)] + label);
        string[] prefixes = ["/api/media/private?key=", "/media/private?key=", "/media/public?key=", "/api/media/public?key="];
        var refs = new Doc("$in", new BsonArray(keys.SelectMany(k => prefixes.Select(p => p + Encode(k)))));
        var match = new Doc{{"deletedAtIso",new Doc("$in",new BsonArray{"",BsonNull.Value})},
       {"$or",new BsonArray{new Doc("attachments.url",refs),new Doc("attachments.previewUrl",refs)}}};
        HashSet<string> seen = [];
        using var rows = await db.Table("chatMessages").Find(match).Project<Doc>(new Doc("chatId", 1)).ToCursorAsync();
        while (await rows.MoveNextAsync()) foreach (var row in rows.Current)
        {
            var id = row.Text("chatId");
            if (id == "" || !seen.Add(id)) continue;
            try { await Chats.Require(db, user, id); return true; } catch (BadHttpRequestException e) when (e.StatusCode == 404) { }
        }
        return false;
    }
    static async Task<IResult> Read(HttpContext ctx)
    {
        var secure = ctx.Request.Path.Value!.EndsWith("/private");
        var actor = secure ? await MediaSession.Viewer(ctx) : default;
        var key = ctx.Request.Query["key"].ToString();
        Validate(key);
        if (!secure && !Public(key)) return Results.Redirect(Url(key), preserveMethod: true);
        if (secure && !await Visible(actor.Db, actor.User, key)) throw Reject(403);
        if (secure) await Policy.Authorize(actor.Db, "media.read", actor.User.Text("userId"), actor.User.Text("userId"), key, "actorCanReadMedia");
        try
        {
            var obj = await Client.Value.GetObjectAsync(Bucket, key, ctx.RequestAborted);
            ctx.Response.RegisterForDispose(obj);
            ctx.Response.Headers.CacheControl = secure ? "no-store, private" : "max-age=31536000, public";
            if (key.StartsWith("private/documents/")) ctx.Response.Headers.ContentDisposition = "attachment";
            return Results.Stream(obj.ResponseStream, obj.Headers.ContentType ?? "application/octet-stream");
        }
        catch (AmazonS3Exception e) { throw Reject(e.StatusCode == HttpStatusCode.NotFound ? 404 : 503); }
    }
    static async Task<string> Put(string key, string mime, byte[] data, CancellationToken cancel)
    {
        using var body = new MemoryStream(data);
        await Client.Value.PutObjectAsync(new PutObjectRequest { BucketName = Bucket, Key = key, InputStream = body, ContentType = mime }, cancel);
        return Url(key);
    }
    static async Task<IResult> Store(string prefix, string kind, string name, string mime, byte[] data, CancellationToken cancel)
    {
        if (kind != "images")
        {
            var ext = Path.GetExtension(name).ToLowerInvariant();
            return Results.Json(new { uploaded = true, url = await Put(prefix + (Regex.IsMatch(ext, @"\A\.[a-z0-9]{1,10}\z") ? ext : ""), mime, data, cancel) });
        }
        var images = await Images.Convert(data, mime, cancel);
        images.Add("original", data);
        var variants = new View();
        List<string> keys = [];
        try
        {
            foreach (var (label, bytes) in images)
            {
                var key = prefix + "/" + label + (label == "original" ? "" : ".webp");
                variants[label + "Url"] = await Put(key, label == "original" ? mime : "image/webp", bytes, cancel);
                keys.Add(key);
            }
        }
        catch
        {
            foreach (var key in keys) await Client.Value.DeleteObjectAsync(Bucket, key, CancellationToken.None);
            throw;
        }
        return Results.Json(new View(variants) { { "uploaded", true }, { "url", variants["largeUrl"] }, { "imageUrl", variants["largeUrl"] }, { "imageSet", variants } });
    }
    static async Task<IResult> Upload(HttpContext ctx)
    {
        var user = await Session.Identify(ctx);
        var imported = ctx.Request.Path.Value!.EndsWith("/import");
        var kind = imported ? "images" : ctx.Request.Path.Value!.Split('/').Last();
        if (ctx.Request.ContentLength > MaxBytes) throw Reject(413);
        var cancel = ctx.RequestAborted;
        string owner, entity, name, mime;
        byte[] data;
        Doc fields;
        IFormFile? file = null;
        if (imported) fields = await ctx.Body();
        else
        {
            if (!ctx.Request.HasFormContentType) throw Reject(400);
            var form = await ctx.Request.ReadFormAsync(cancel);
            fields = new Doc { { "ownerId", form["ownerId"].ToString() }, { "entityId", form["entityId"].ToString() } };
            file = form.Files.GetFile(kind.TrimEnd('s')) ?? throw Reject(400);
            if (file.Length > MaxBytes) throw Reject(413);
        }
        owner = fields.Text("ownerId");
        entity = fields.Text("entityId");
        if (owner == "" || kind == "documents" && entity == "") throw Reject(400);
        if (owner != user.Text("userId") && (kind == "documents" || !ctx.IsDemo())) throw Reject(403);
        if (kind == "documents" || !ctx.IsDemo()) await Policy.Authorize(ctx.Db(), imported ? "user.media.import" : "user.media.upload", user.Text("userId"), owner, owner);
        var scope = "private";
        if (kind != "documents")
        {
            if (ctx.IsDemo()) scope = "public/demo";
            else if (entity == "deployment-branding-logo" && user.Flag("operator")) scope = "public/branding";
        }
        var prefix = string.Join("/", scope, kind, Segment(owner), Segment(entity) is { Length: > 0 } e ? e : "shared", DateTimeOffset.UtcNow.ToUnixTimeMilliseconds() + "-" + Guid.NewGuid());
        Validate(prefix);
        if (imported)
        {
            var result = await Images.Download(fields.Text("imageUrl"), cancel);
            if (result == null) return Results.Json(new View("url imageUrl imageSet originalUrl smallUrl mediumUrl largeUrl".Split(' ').ToDictionary(k => k, k => (object?)null)) { { "uploaded", false } });
            (data, mime) = result.Value;
            name = "image";
        }
        else
        {
            using var buffer = new MemoryStream();
            await file!.CopyToAsync(buffer, cancel);
            data = buffer.ToArray(); name = file.FileName;
            mime = file.ContentType.Split(';')[0].ToLowerInvariant();
        }
        if (data.Length == 0 || !Types[kind].Contains(mime)) throw Reject(kind == "documents" ? 400 : 503);
        try { return await Store(prefix, kind, name, mime, data, cancel); } catch (AmazonS3Exception) { throw Reject(503); }
    }
    public static void MapAssets(this WebApplication app)
    {
        foreach (var scope in new[] { "public", "private" }) app.MapGet("/media/" + scope, (Func<HttpContext, Task<IResult>>)Read);
        foreach (var kind in Types.Keys.Append("images/import")) app.MapPost("/media/" + kind, (Func<HttpContext, Task<IResult>>)Upload);
        app.Lifetime.ApplicationStopping.Register(() => { if (Client.IsValueCreated) Client.Value.Dispose(); });
    }
}
