using System.Security.Cryptography;
using System.Text;
using Microsoft.AspNetCore.WebUtilities;
namespace MyScoutee;

public static class IntegrationSettings
{
    public const string Scope = "myscoutee:api";
    static readonly string[] Modes = ["blocked", "write", "read", "full"];
    public static bool DemoRealm => Env("CONFIG_MCP_DEMO_ENABLED", (!Production).ToString()).Equals("true", StringComparison.OrdinalIgnoreCase) &&
       !Env("FIREBASE_ENABLED", Production.ToString()).Equals("true", StringComparison.OrdinalIgnoreCase);
    public static IMongoDatabase Realm(HttpContext ctx) => DemoRealm ? ctx.Databases().Demo : ctx.Databases().Real;
    public static string Hash(string value) => WebEncoders.Base64UrlEncode(SHA256.HashData(Encoding.UTF8.GetBytes(value)));
    public static string Secret(string prefix) => prefix + WebEncoders.Base64UrlEncode(RandomNumberGenerator.GetBytes(32));
    public static bool Active(Doc? u) => u != null && u.Text("deletedAtIso") == "" && u.Text("status") is not ("D" or "B" or "I") &&
        u.Text("profileStatus").ToLowerInvariant() is not ("deleted" or "blocked" or "inactive");
    public static bool Admin(Doc? u) => Active(u) && (u.Text("hostTier").ToLowerInvariant() == "admin" || u.Text("statusText").ToLowerInvariant() == "admin workspace" ||
        u.Text("userId") is "admin-demo-ava" or "admin-demo-noel");
    public static Doc Valid() => new() { { "revokedAtIso", new Doc("$in", new BsonArray { BsonNull.Value, "" }) }, { "expiresAtIso", new Doc("$gt", Iso()) } };
    public static bool Redirect(string uri) => uri.Length <= 2048 && Uri.TryCreate(uri, UriKind.Absolute, out var url) && url.UserInfo == "" && url.Fragment == "" && url.Host != "" &&
        (url.Scheme == "https" || url.Scheme == "http" && url.Host is "localhost" or "127.0.0.1" or "[::1]");
    public static async Task<(string Base, string Origin)> Endpoint(IMongoDatabase db)
    {
        var doc = await db.Table("deploymentConfigurations").Find(new Doc("_id", "deployment-configuration")).Project<Doc>(new Doc("integration.publicBaseUrl", 1)).FirstOrDefaultAsync();
        var url = doc.Object("integration").Text("publicBaseUrl");
        if (url == "") url = Env("INTEGRATION_PUBLIC_BASE_URL", (Production ? "https" : "http") + "://localhost/api/integrations/v1");
        if (!Redirect(url)) throw Reject(503);
        return (url.TrimEnd('/'), new Uri(url).GetLeftPart(UriPartial.Authority));
    }
    public static string Mode(Doc u, string? id = null, bool mcp = false)
    {
        if (u.GetValue("integrationAccess", BsonNull.Value) is not (BsonNull or Doc)) return "blocked";
        var access = u.Object("integrationAccess");
        if (access.GetValue("mcp", BsonNull.Value) is not (BsonNull or BsonString) ||
            access.GetValue("clients", BsonNull.Value) is not (BsonNull or Doc)) return "blocked";
        var ceiling = Math.Max(0, Array.IndexOf(Modes, access.Text("mcp").ToLowerInvariant()));
        if (id == null) return Modes[ceiling];
        var clients = access.Object("clients");
        if (clients.Values.Any(value => !value.IsString)) return "blocked";
        var rank = clients.Contains(id) ? Math.Max(0, Array.IndexOf(Modes, clients.Text(id).ToLowerInvariant())) : 1;
        return Modes[mcp ? Math.Min(ceiling, rank) : rank];
    }
    static object Token(Doc t, Doc user) => new
    {
        id = t.Id(),
        name = t.Text("name"),
        prefix = t.Text("tokenPrefix"),
        createdAt = t.Text("createdAtIso"),
        expiresAt = t.Text("expiresAtIso"),
        claimedAt = t.Value("claimedAtIso"),
        claimedAddress = t.Value("claimedAddress"),
        lastUsedAt = t.Value("lastUsedAtIso"),
        accessMode = Mode(user, t.Id())
    };
    static object Client(Doc t, Doc user) => new
    {
        clientId = t.Text("oauthClientId") is { Length: > 0 } key ? key : t.Id(),
        manual = t.Text("oauthClientId") == "",
        redirectUri = t.Text("redirectUri"),
        token = Token(t, user)
    };
    static Task<List<Doc>> Tokens(IMongoDatabase db, string owner) => db.Table("integrationTokens").Find(Valid().Add("ownerUserId", owner)).Sort(new Doc("createdAtIso", -1)).ToListAsync();
    public static async Task<Doc?> Claim(HttpContext ctx, IMongoDatabase db, string value, string client, string scope)
    {
        if (!value.StartsWith("msc_", StringComparison.Ordinal) || !Guid.TryParseExact(client, "D", out _)) return null;
        var hash = Hash(client.ToLowerInvariant());
        var ts = Iso();
        var match = Valid().Add("scope", scope == "integration" ? new Doc("$in", new BsonArray { BsonNull.Value, "", scope }) : new BsonString(scope))
            .Add("tokenHash", Hash(value)).Add("claimedClientIdHash", new Doc("$in", new BsonArray { BsonNull.Value, "", hash }));
        var fields = new Doc{{"claimedClientIdHash",hash},{"lastUsedAtIso",ts},{"claimedAtIso",new Doc("$ifNull",new BsonArray{"$claimedAtIso",ts})},
            {"claimedAddress",new Doc("$ifNull",new BsonArray{"$claimedAddress",ctx.Connection.RemoteIpAddress?.ToString()??""})}};
        PipelineDefinition<Doc, Doc> pipeline = new Doc[] { new("$set", fields) };
        return await db.Table("integrationTokens").FindOneAndUpdateAsync(match, Builders<Doc>.Update.Pipeline(pipeline), new FindOneAndUpdateOptions<Doc> { ReturnDocument = ReturnDocument.After });
    }
    static string Kind(Doc token) => token.Text("scope") is { Length: > 0 } scope ? scope : "integration";
    public static async Task<(Doc Token, string Value)> Issue(IMongoDatabase db, Doc user, string kind, Doc data, string uri = "", string client = "")
    {
        var uid = user.Text("userId");
        var owned = (await Tokens(db, uid)).Where(t => Kind(t) == kind).ToArray();
        if (client != "" && owned.FirstOrDefault(t => t.Text("oauthClientId") == client) is { } existing) return (existing, "");
        if (owned.Length >= 3) throw Reject(409);
        var days = data.Contains("expiresInDays") ? data.CountOf("expiresInDays") : 90;
        if (days is < 1 or > 365) throw Reject(400);
        var value = Secret("msc_");
        var name = data.Text("name");
        var token = new Doc{{"_id",Guid.NewGuid().ToString()},{"ownerUserId",uid},{"scope",kind},{"name",name==""?$"Integration key {owned.Length+1}":name[..Math.Min(80,name.Length)]},
            {"tokenHash",Hash(value)},{"tokenPrefix",value[..12]},{"createdAtIso",Iso()},{"expiresAtIso",DateTime.UtcNow.AddDays(days).ToString("yyyy-MM-dd'T'HH:mm:ss.fff'Z'")},
            {"redirectUri",uri},{"oauthClientId",client}};
        await db.Table("integrationTokens").InsertOneAsync(token);
        return (token, value);
    }
    static async Task Save(IMongoDatabase db, Doc u, string kind, List<Doc> owned, Doc data)
    {
        if (data.GetValue("accessRevision", BsonNull.Value) is not { IsNumeric: true } raw || raw.ToInt64() < 0 || !Modes.Contains(data.Text("mcpAccess"))) throw Reject(400);
        var revision = raw.ToInt64();
        var allowed = owned.Where(t => Kind(t) == kind || Kind(t) == "mcp").Select(t => t.Id()).ToHashSet();
        var values = new Doc(owned.Select(t => new BsonElement(t.Id(), Mode(u, t.Id()).ToUpperInvariant())));
        HashSet<string> seen = [];
        foreach (var c in data.List("clients").OfType<Doc>())
        {
            var id = c.Text("id");
            if (id == "" || !seen.Add(id) || !Modes.Contains(c.Text("accessMode"))) throw Reject(400);
            if (!allowed.Contains(id)) throw Reject(409);
            values[id] = c.Text("accessMode").ToUpperInvariant();
        }
        var filter = new Doc("userId", u.Text("userId"));
        if (revision > 0) filter["integrationAccess.revision"] = revision;
        else filter["$or"] = new BsonArray { new Doc("integrationAccess", BsonNull.Value), new Doc("integrationAccess.revision", 0) };
        var access = new Doc { { "revision", revision + 1 }, { "mcp", data.Text("mcpAccess").ToUpperInvariant() }, { "clients", values } };
        var result = await db.Table("users").UpdateOneAsync(filter, new Doc("$set", new Doc("integrationAccess", access)));
        if (result.MatchedCount == 0) throw Reject(409);
        u["integrationAccess"] = access;
    }

    public static void Register(WebApplication app)
    {
        foreach (var (kind, path) in new[] { ("integration", "/integrations"), ("admin-client", "/admin/client-api"), ("mcp", "/integrations/mcp") })
        {
            var clients = path + (kind == "mcp" ? "/clients" : "/tokens");
            async Task<Doc> Actor(HttpContext ctx)
            {
                var user = await Session.Identify(ctx);
                if (kind == "admin-client" && !Admin(user)) throw Reject(403);
                return user;
            }
            app.MapMethods(path + "/settings", kind == "mcp" ? ["GET"] : ["GET", "PUT"], async (HttpContext ctx) =>
            {
                var u = await Actor(ctx);
                var owned = await Tokens(ctx.Db(), u.Text("userId"));
                if (ctx.Request.Method == "PUT") await Save(ctx.Db(), u, kind, owned, await ctx.Body());
                var (url, origin) = await Endpoint(ctx.Db());
                var mcp = new { resource = origin + "/mcp/private", maxClients = 3, remoteEnabled = DemoRealm == ctx.IsDemo(), accessMode = Mode(u), clients = owned.Where(t => Kind(t) == "mcp").Select(t => Client(t, u)) };
                if (kind == "mcp") return Results.Json(mcp);
                return Results.Json(new
                {
                    baseUrl = kind == "admin-client" ? "/api/admin-client/v1" : url,
                    maxActiveTokens = 3,
                    maxBatchSize = 1000,
                    tokens = owned.Where(t => Kind(t) == kind).Select(t => Token(t, u)),
                    mcp,
                    accessRevision = u.Object("integrationAccess").CountOf("revision")
                });
            });
            app.MapPost(clients, async (HttpContext ctx) =>
            {
                var u = await Actor(ctx);
                var data = ctx.Request.ContentLength == 0 ? new Doc() : await ctx.Body();
                var uri = kind == "mcp" ? data.Text("redirectUri") : "";
                if (kind == "mcp" && (data.Text("name").Length is < 1 or > 80 || uri != "" && !Redirect(uri))) throw Reject(400);
                var (token, value) = await Issue(ctx.Db(), u, kind, data, uri);
                ctx.Response.Headers.CacheControl = "no-store";
                return kind == "mcp" ? Results.Json(new { client = Client(token, u), secret = value }) : Results.Json(new { token = Token(token, u), value });
            });
            app.MapDelete(clients + "/{id}", async (HttpContext ctx, string id) =>
            {
                var u = await Actor(ctx);
                var filter = new Doc { { "ownerUserId", u["userId"] }, { "_id", id }, { "scope", kind } };
                var result = await ctx.Db().Table("integrationTokens").UpdateOneAsync(filter, new Doc("$set", new Doc("revokedAtIso", Iso())));
                if (result.MatchedCount == 0) throw Reject(404);
                if (kind == "mcp") await ctx.Db().Table("mcpAuthorizations").UpdateManyAsync(new Doc("tokenId", id), new Doc("$set", new Doc("revoked", true)));
                return Results.Ok();
            });
        }
    }
}
