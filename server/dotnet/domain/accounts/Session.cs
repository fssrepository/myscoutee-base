using System.Security.Cryptography;
using System.Text;
using System.Text.RegularExpressions;
using Microsoft.AspNetCore.WebUtilities;
using Microsoft.Extensions.DependencyInjection;

namespace MyScoutee;

public static partial class Session
{
    static readonly int Limit = int.Parse(Env("AUTH_MAX_ACTIVE_SESSIONS", "-1"));
    [GeneratedRegex(@"\A[A-Za-z0-9._:-]{1,128}\z")]
    private static partial Regex Opaque();
    static string SessionId(HttpContext ctx) => ctx.Header("X-App-Session-Id") is { Length: > 0 } sid ? sid :
        ctx.WebSockets.IsWebSocketRequest ? ctx.Param("sessionId") : "";
    public static string Digest(string input) => Convert.ToHexStringLower(SHA256.HashData(Encoding.UTF8.GetBytes(input)));
    public static async Task<Doc> Identify(HttpContext ctx, bool login = false)
    {
        if (!login && ctx.Items[Delegation.Actor] is Doc actor) return actor;
        var db = ctx.Db();
        var states = db.Table("userSessionStates");
        var auth = ctx.Header("Authorization");
        var ws = ctx.WebSockets.IsWebSocketRequest;
        var sid = SessionId(ctx);
        string uid;
        Doc? user = null;
        var member = Env("SPRING_PROFILES_ACTIVE") == "dev" && Env("FIREBASE_ENABLED") == "false" ? Env("MEMBER_USER").Trim().ToLowerInvariant() : "";
        if (ctx.IsDemo())
        {
            if (auth.StartsWith("Bearer ", StringComparison.OrdinalIgnoreCase) || ws && ctx.Request.Query.ContainsKey("token")) throw Reject(401);
            uid = ctx.Header("X-Demo-User-Id");
            if (uid == "" && ws) uid = ctx.Param("userId");
            if (uid == "") throw Reject(401);
            if (!login)
            {
                var state = await states.Find(new Doc("_id", uid)).Project<Doc>(new Doc("activeSessions.sessionId", 1)).FirstOrDefaultAsync(ctx.RequestAborted);
                if (state != null && (!Opaque().IsMatch(sid) || !state.List("activeSessions").OfType<Doc>().Any(s => s.Text("sessionId") == sid))) throw Reject(401);
            }
        }
        else if (member != "" && auth == "" && !login && !(ws && ctx.Request.Query.ContainsKey("token")))
        {
            user = await db.Table("users").Find(new Doc("email", member)).FirstOrDefaultAsync(ctx.RequestAborted) ?? throw Reject(401);
            uid = user.Text("userId");
            var state = await states.Find(new Doc("_id", uid)).Project<Doc>(new Doc("activeSessions.sessionId", 1)).FirstOrDefaultAsync(ctx.RequestAborted);
            if (state != null && (!Opaque().IsMatch(sid) || !state.List("activeSessions").OfType<Doc>().Any(s => s.Text("sessionId") == sid))) throw Reject(401);
        }
        else
        {
            if (login) throw Reject(401);
            var token = auth.StartsWith("Bearer ", StringComparison.OrdinalIgnoreCase) ? auth[7..].Trim() : ws ? ctx.Param("token") : "";
            var parts = token.Split('.');
            if (token.Length > 1024 || parts.Length != 3 || parts[2].Length != 64 || !parts[2].All(char.IsAsciiHexDigit)) throw Reject(401);
            try
            {
                uid = Encoding.UTF8.GetString(WebEncoders.Base64UrlDecode(parts[0]));
                var id = Encoding.UTF8.GetString(WebEncoders.Base64UrlDecode(parts[1]));
                if (uid == "" || !Opaque().IsMatch(id) || sid != "" && sid != id) throw Reject(401);
                sid = id;
            }
            catch (FormatException) { throw Reject(401); }
            var match = new Doc { { "sessionId", sid }, { "accessTokenHash", Digest(token) }, { "accessTokenExpiresAt", new Doc("$gt", DateTime.UtcNow) } };
            if (!await states.Find(new Doc { { "_id", uid }, { "activeSessions", new Doc("$elemMatch", match) } }).AnyAsync(ctx.RequestAborted)) throw Reject(401);
        }
        user ??= await db.Table("users").Find(new Doc("userId", uid)).FirstOrDefaultAsync(ctx.RequestAborted) ?? throw Reject(401);
        var settings = await ctx.RequestServices.GetRequiredService<Catalog>().Settings(db);
        var email = user.Text("email").ToLowerInvariant();
        user["admin"] = email != "" && settings.Flag("adminAccessEnabled") && settings.List("adminEmails").Contains(email);
        user["operator"] = user.Flag("operator") || !ctx.IsDemo() && email != "" && Env("OPERATOR_USER").Equals(email, StringComparison.OrdinalIgnoreCase);
        user["sessionId"] = sid;
        return user;
    }

    static Doc Client(string agent)
    {
        var ua = agent.ToLowerInvariant();
        string Detect(string fallback, params (string token, string label)[] values) => values.FirstOrDefault(x => ua.Contains(x.token)).label ?? fallback;
        var browser = Detect("Browser", ("edg/", "Edge"), ("firefox/", "Firefox"), ("chrome/", "Chrome"), ("crios/", "Chrome"), ("safari/", "Safari"));
        var os = Detect("unknown OS", ("android", "Android"), ("iphone", "iOS"), ("ipad", "iOS"), ("windows", "Windows"), ("mac os", "macOS"), ("macintosh", "macOS"), ("linux", "Linux"));
        var device = ua.Contains("android") || ua.Contains("mobile") || ua.Contains("iphone") ? "mobile" : "desktop";
        return new Doc { { "clientLabel", $"{browser} on {os} {device}" }, { "browser", browser }, { "deviceType", device }, { "operatingSystem", os }, { "userAgentHash", Digest(agent) } };
    }

    static async Task<IResult> Login(HttpContext ctx)
    {
        var data = await ctx.Body();
        var sid = SessionId(ctx);
        var attempt = data.Text("attemptId");
        if (!Opaque().IsMatch(sid) || !Opaque().IsMatch(attempt)) throw Reject(400);
        var proof = await Identity.Login(ctx, data);
        var user = proof?.User ?? await Identify(ctx, true);
        var id = user.Text("userId");
        var audits = ctx.Db().Table("userLoginAudits");
        var states = ctx.Db().Table("userSessionStates");
        var key = new Doc("_id", id);
        var attemptKey = new Doc("attemptId", attempt);
        var cancel = ctx.RequestAborted;
        var audit = await audits.Find(attemptKey).FirstOrDefaultAsync(cancel);
        var existingSession = audit != null;
        Doc? state = null;
        if (audit == null)
        {
            var ts = Iso();
            var agent = Client(ctx.Header("User-Agent"));
            var provider = data.Text("provider").ToLowerInvariant();
            if (provider is not ("demo" or "google" or "facebook" or "email" or "firebase")) provider = "unknown";
            if (proof != null) provider = proof.Provider;
            var initial = new Doc { { "userId", id }, { "createdDate", ts }, { "updatedDate", ts }, { "activeSessions", new BsonArray() } };
            try { await states.UpdateOneAsync(key, new Doc("$setOnInsert", initial), new UpdateOptions { IsUpsert = true }, cancel); }
            catch (MongoWriteException e) when (e.WriteError.Category == ServerErrorCategory.DuplicateKey) { }
            var match = new Doc { { "_id", id }, { "activeSessions.sessionId", new Doc("$ne", sid) } };
            if (Limit > 0) match.Add($"activeSessions.{Limit - 1}", new Doc("$exists", false));
            var entry = new Doc { { "sessionId", sid }, { "clientLabel", agent["clientLabel"] }, { "provider", provider }, { "createdAtIso", ts }, { "lastSeenAtIso", ts }, { "emailVerified", proof?.Verified ?? false } };
            var after = new FindOneAndUpdateOptions<Doc> { ReturnDocument = ReturnDocument.After };
            state = await states.FindOneAndUpdateAsync(match, new Doc { { "$push", new Doc("activeSessions", entry) }, { "$set", new Doc("updatedDate", ts) } }, after, cancel);
            if (state == null)
            {
                match = new Doc { { "_id", id }, { "activeSessions.sessionId", sid } };
                state = await states.FindOneAndUpdateAsync(match, new Doc("$set", new Doc { { "activeSessions.$.lastSeenAtIso", ts }, { "updatedDate", ts } }), after, cancel);
                existingSession = state != null;
            }
            audit = agent.Merge(new Doc{{"sessionId",sid},{"userId",id},{"attemptId",attempt},{"provider",provider},{"attemptedAtIso",ts},
                {"sourceAddress",ctx.Connection.RemoteIpAddress?.ToString()??""},{"outcome",state==null?"BLOCKED_LIMIT":"ACCEPTED"}});
            try { await audits.InsertOneAsync(audit, cancellationToken: cancel); }
            catch (MongoWriteException e) when (e.WriteError.Category == ServerErrorCategory.DuplicateKey) { audit = await audits.Find(attemptKey).FirstOrDefaultAsync(cancel); }
        }
        if (audit.Text("userId") != id || audit.Text("sessionId") != sid) throw Reject(409);
        state ??= await states.Find(key).FirstOrDefaultAsync(cancel);
        var outcome = audit.Text("outcome");
        var accepted = outcome == "ACCEPTED";
        ctx.Response.Headers.Pragma = "no-cache";
        return Results.Json(new
        {
            accepted,
            existingSession,
            outcome,
            activeSessionCount = state.List("activeSessions").Count,
            maxActiveSessions = Limit,
            message = accepted ? null : await Catalog.Message(ctx, "account.login.session.limit"),
            session = accepted && proof != null ? await Identity.Issue(states, proof, sid) : null
        }, statusCode: accepted ? 200 : 409);
    }

    public static void MapSessions(this WebApplication app)
    {
        if (Limit != -1 && Limit < 1) throw new InvalidOperationException("Invalid AUTH_MAX_ACTIVE_SESSIONS");
        app.MapPost("/auth/session/login", (Func<HttpContext, Task<IResult>>)Login);
        app.MapPost("/auth/me/logout", async (HttpContext ctx) =>
        {
            var user = await Identify(ctx);
            var pull = new Doc("activeSessions", new Doc("sessionId", user["sessionId"]));
            await ctx.Db().Table("userSessionStates").UpdateOneAsync(new Doc("_id", user["userId"]), new Doc { { "$pull", pull }, { "$set", new Doc("updatedDate", Iso()) } }, cancellationToken: ctx.RequestAborted);
            return Results.Json(new { submitted = true, message = (string?)null });
        });
        app.MapGet("/auth/me", async (HttpContext ctx) => { var user = await Identify(ctx); await MediaSession.Issue(ctx, user); return Results.Json(Profile.Project(user)); });

    }
}
