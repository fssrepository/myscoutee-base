using System.Net;
using System.Security.Cryptography;
using System.Text;
using Microsoft.AspNetCore.WebUtilities;
namespace MyScoutee;

public static class Lifecycle
{
    const string Callback = "/auth/facebook/data-deletion";
    static async Task<bool> Schedule(IMongoDatabase db, Doc match, string source)
    {
        var ts = Iso();
        var previous = new Doc("$cond", new BsonArray { new Doc("$eq", new BsonArray { "$profileStatus", "deleted" }), "$previousProfileStatus", new Doc("$ifNull", new BsonArray { "$profileStatus", "public" }) });
        var fields = new Doc { { "status", "D" }, { "profileStatus", "deleted" }, { "deletedAtIso", ts }, { "accountPurgePendingCounterTracked", true }, { "previousProfileStatus", previous } };
        PipelineDefinition<Doc, Doc> pipeline = new Doc[] { new("$set", fields) };
        var before = await db.Table("users").FindOneAndUpdateAsync(match, Builders<Doc>.Update.Pipeline(pipeline), new FindOneAndUpdateOptions<Doc> { Projection = new Doc { { "userId", 1 }, { "accountPurgePendingCounterTracked", 1 } } });
        if (before == null) return false;
        if (!before.Flag("accountPurgePendingCounterTracked"))
        {
            await AdjustPending(db, 1, ts);
        }
        var uid = before["userId"];
        await db.Table("userSessionActions").InsertOneAsync(new Doc{{"userId",uid},{"syncKey",Guid.NewGuid().ToString()},{"action","delete"},{"metadata",source},
            {"createdDate",ts},{"createdUser",uid},{"updatedDate",ts},{"updatedUser",uid}});
        return true;
    }
    static async Task<IResult> Facebook(HttpContext ctx)
    {
        if (!ctx.Request.HasFormContentType) throw Reject(400);
        var form = await ctx.Request.ReadFormAsync();
        if (!form.ContainsKey("signed_request")) throw Reject(400);
        var secret = Env("FACEBOOK_APP_SECRET");
        if (secret == "") throw Reject(503);
        var parts = form["signed_request"].ToString().Trim().Split('.');
        if (parts.Length != 2) throw Reject(400);
        string id;
        try
        {
            var expected = HMACSHA256.HashData(Encoding.UTF8.GetBytes(secret), Encoding.UTF8.GetBytes(parts[1]));
            if (!CryptographicOperations.FixedTimeEquals(WebEncoders.Base64UrlDecode(parts[0]), expected)) throw Reject(400);
            using var json = System.Text.Json.JsonDocument.Parse(WebEncoders.Base64UrlDecode(parts[1]));
            var data = json.RootElement;
            if (data.ValueKind != System.Text.Json.JsonValueKind.Object || data.TryGetProperty("algorithm", out var algo) && algo.ToString().Trim().ToUpperInvariant() is not ("" or "HMAC-SHA256") ||
                !data.TryGetProperty("user_id", out var uid) || uid.ValueKind is not (System.Text.Json.JsonValueKind.String or System.Text.Json.JsonValueKind.Number)) throw Reject(400);
            id = uid.ToString().Trim();
            if (id == "") throw Reject(400);
        }
        catch (Exception e) when (e is FormatException or System.Text.Json.JsonException) { throw Reject(400); }
        await Schedule(ctx.Db(), new Doc("facebookId", id), "facebook-data-deletion");
        var code = "FB" + Convert.ToHexString(SHA256.HashData(Encoding.UTF8.GetBytes(id)), 0, 12);
        var origin = (Environment.GetEnvironmentVariable("EMAIL_BASE_URL") ?? (Production ? "https://localhost" : "http://localhost")).Trim();
        if (origin == "") origin = "https://myscoutee.com";
        return Results.Json(new { url = origin.TrimEnd('/') + "/api" + Callback + "/status?code=" + code, confirmation_code = code });
    }
    public static void MapLifecycle(this WebApplication app)
    {
        app.MapGet(Callback + "/status", (HttpContext ctx) =>
        {
            var code = WebUtility.HtmlEncode(ctx.Param("code"));
            return Results.Content("<!doctype html><html lang=\"en\"><head><meta charset=\"utf-8\"><meta name=\"viewport\" content=\"width=device-width, initial-scale=1\"><title>MyScoutee data deletion status</title><style>body{font-family:system-ui,-apple-system,BlinkMacSystemFont,\"Segoe UI\",sans-serif;margin:0;background:#f6f7fb;color:#10233f;}main{max-width:720px;margin:48px auto;padding:32px;background:#fff;border:1px solid #d8e0ee;border-radius:12px;box-shadow:0 16px 40px rgba(16,35,63,.08);}h1{margin:0 0 12px;font-size:28px;line-height:1.15;}p{font-size:16px;line-height:1.6;color:#41516d;}strong{color:#10233f;}</style></head><body><main><h1>MyScoutee data deletion status</h1>" + (code != "" ? "<p>Confirmation code: <strong>" + code + "</strong></p><p>The deletion request has been received. If it matches an existing MyScoutee account, that account is scheduled for deletion through the same account deletion flow used in the app.</p>" : "<p>No confirmation code was provided. If you requested deletion through Meta/Facebook, use the status URL returned with the confirmation response.</p>") + "<p>Deleted accounts can be reactivated within 30 days. After that window, eligible account data is permanently purged or anonymized according to the privacy policy.</p></main></body></html>", "text/html; charset=utf-8");
        });
        app.MapPost(Callback, (Func<HttpContext, Task<IResult>>)Facebook);
        app.MapPost("/auth/me/delete", async (HttpContext ctx) =>
        {
            var uid = (await Session.Identify(ctx)).Text("userId");
            if (ctx.Request.ContentLength != 0 && (await ctx.Body()).Text("userId") is { Length: > 0 } subject && subject != uid) throw Reject(403);
            if (!ctx.IsDemo()) await Policy.Authorize(ctx.Db(), "user.profile.delete", uid, uid, uid);
            return Results.Json(new { submitted = await Schedule(ctx.Db(), new Doc("userId", uid), "status:D"), message = (string?)null });
        });
    }
    public static async Task AdjustPending(IMongoDatabase db, int delta, string ts)
    {
        var count = new Doc("$add", new BsonArray { new Doc("$ifNull", new BsonArray { "$runState.pendingCount", 0 }), delta }); count = new Doc("$max", new BsonArray { 0, count });
        var pending = new Doc { { "runState.pendingCount", count }, { "runState.pendingCountUnit", "admin.jobs.table.affected" }, { "runState.pendingCountUpdatedAtIso", ts } };
        PipelineDefinition<Doc, Doc> increment = new Doc[] { new("$set", pending) };
        await db.Table("notificationRuleConfigs").UpdateOneAsync(new Doc { { "baseGroupId", BsonNull.Value }, { "ruleKey", "account-purge" } }, Builders<Doc>.Update.Pipeline(increment));
    }
}
