using System.Security.Cryptography;
using System.Text;
using System.Text.RegularExpressions;
using Microsoft.AspNetCore.WebUtilities;
using Microsoft.Extensions.DependencyInjection;
namespace MyScoutee;

static class MediaSession
{
    const string Cookie = "myscoutee_media_session";
    public static async Task Issue(HttpContext ctx, Doc user)
    {
        var sid = ctx.Header("X-App-Session-Id");
        if (sid == "") return;
        var uid = user.Text("userId");
        var states = ctx.Db().Table("userSessionStates");
        var old = ctx.Request.Cookies[Cookie];
        if (old is { Length: > 0 and <= 512 } && old.StartsWith("demo.") == ctx.IsDemo())
        {
            var active = new Doc { { "sessionId", sid }, { "mediaTokenHash", Session.Digest(old) } };
            if (await states.Find(new Doc { { "_id", uid }, { "activeSessions", new Doc("$elemMatch", active) } }).AnyAsync()) return;
        }
        var value = (ctx.IsDemo() ? "demo." : "") + WebEncoders.Base64UrlEncode(Encoding.UTF8.GetBytes(uid)) + "." + Convert.ToHexStringLower(RandomNumberGenerator.GetBytes(32));
        if ((await states.UpdateOneAsync(new Doc { { "_id", uid }, { "activeSessions.sessionId", sid } }, new Doc("$set", new Doc("activeSessions.$.mediaTokenHash", Session.Digest(value))))).MatchedCount > 0)
            ctx.Response.Cookies.Append(Cookie, value, new CookieOptions { Path = "/", Secure = ctx.Request.IsHttps, HttpOnly = true, SameSite = SameSiteMode.Strict });
    }
    public static async Task<(IMongoDatabase Db, Doc User)> Viewer(HttpContext ctx)
    {
        if (ctx.Items[Delegation.Media] is ValueTuple<IMongoDatabase, Doc> media) return media;
        var value = ctx.Request.Cookies[Cookie] ?? "";
        var m = Regex.Match(value, @"\A(demo\.)?([a-zA-Z0-9_-]+)\.[0-9a-f]{64}\z");
        if (!m.Success || value.Length > 512) throw Reject(401);
        string uid;
        try { uid = Encoding.UTF8.GetString(WebEncoders.Base64UrlDecode(m.Groups[2].Value)); } catch (FormatException) { throw Reject(401); }
        bool demo = m.Groups[1].Success;
        var db = demo ? ctx.Databases().Demo : ctx.Databases().Real;
        var criteria = new Doc("mediaTokenHash", Session.Digest(value));
        if (!demo) criteria["accessTokenExpiresAt"] = new Doc("$gt", DateTime.UtcNow);
        if (!await db.Table("userSessionStates").Find(new Doc { { "_id", uid }, { "activeSessions", new Doc("$elemMatch", criteria) } }).AnyAsync()) throw Reject(401);
        return await Profile(ctx, db, uid);
    }
    internal static async Task<(IMongoDatabase Db, Doc User)> Profile(HttpContext ctx, IMongoDatabase db, string uid)
    {
        var u = await db.Table("users").Find(new Doc("userId", uid)).Project<Doc>(new Doc { { "userId", 1 }, { "workspaceGroupId", 1 }, { "email", 1 } }).FirstOrDefaultAsync() ?? throw Reject(403);
        var cfg = await ctx.RequestServices.GetRequiredService<Catalog>().Settings(db);
        u["admin"] = cfg.Flag("adminAccessEnabled") && cfg.List("adminEmails").Contains(u.Text("email").ToLowerInvariant());
        return (db, u);
    }
}
