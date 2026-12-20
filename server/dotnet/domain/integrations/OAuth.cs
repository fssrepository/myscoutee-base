using Microsoft.AspNetCore.WebUtilities;
using System.Text;
using System.Text.RegularExpressions;
using static MyScoutee.IntegrationSettings;

namespace MyScoutee;

static class OAuth
{
    static readonly string[] Grants = ["authorization_code", "refresh_token"];
    static IResult Error(string error = "invalid_grant", int status = 400) => Results.Json(new { error }, statusCode: status);

    static async Task<IResult> RegisterClient(HttpContext ctx)
    {
        var data = await ctx.Body();
        var name = data.Text("client_name");
        var uris = data.List("redirect_uris");
        if (name.Length is < 1 or > 80 || uris.Count is < 1 or > 5 || data.GetValue("scope", Scope) != Scope ||
            data.GetValue("token_endpoint_auth_method", "none") != "none" ||
            (data.Contains("response_types") && !data.List("response_types").Equals(new BsonArray { "code" })) ||
            data.Contains("grant_types") && (!data.List("grant_types").Contains("authorization_code") ||
                data.List("grant_types").Any(g => !g.IsString || !Grants.Contains(g.AsString)))) return Error("invalid_client_metadata");
        if (uris.Any(url => !url.IsString || !Redirect(url.AsString))) return Error("invalid_request");
        var rows = Realm(ctx).Table("mcpOAuthClients");
        if (await rows.CountDocumentsAsync(new Doc("createdAt", new Doc("$gt", DateTime.UtcNow.AddMinutes(-1))), new CountOptions { Limit = 60 }) >= 60 ||
            await rows.CountDocumentsAsync(new Doc(), new CountOptions { Limit = 10000 }) >= 10000) return Error("temporarily_unavailable", 429);
        var id = "mcp_" + Guid.NewGuid();
        var urls = uris.Select(url => url.AsString).Distinct().ToArray();
        await rows.InsertOneAsync(new Doc { { "_id", id }, { "name", name }, { "redirectUris", new BsonArray(urls) }, { "createdAt", DateTime.UtcNow }, { "expiresAt", DateTime.UtcNow.AddDays(90) } });
        ctx.Response.Headers.CacheControl = "no-store";
        return Results.Json(new
        {
            client_id = id,
            client_id_issued_at = DateTimeOffset.UtcNow.ToUnixTimeSeconds(),
            client_name = name,
            redirect_uris = urls,
            token_endpoint_auth_method = "none",
            grant_types = Grants,
            response_types = new[] { "code" },
            scope = Scope
        }, statusCode: 201);
    }

    static async Task<Doc?> Client(IMongoDatabase db, string id)
    {
        if (id.StartsWith("mcp_", StringComparison.Ordinal))
            return await db.Table("mcpOAuthClients").Find(new Doc { { "_id", id }, { "expiresAt", new Doc("$gt", DateTime.UtcNow) } }).FirstOrDefaultAsync();
        return await db.Table("integrationTokens").Find(Valid().Add("_id", id).Add("scope", "mcp").Add("oauthClientId", new Doc("$in", new BsonArray { "", BsonNull.Value }))).FirstOrDefaultAsync();
    }

    static async Task<IResult> Authorize(HttpContext ctx)
    {
        var user = await Session.Identify(ctx);
        var uid = user.Text("userId");
        if (ctx.IsDemo() != DemoRealm) throw Reject(403);
        var db = ctx.Db();
        var consent = ctx.Request.Path.Value!.EndsWith("/consent", StringComparison.Ordinal);
        var data = await ctx.Body();
        var auth = consent ? data.Object("authorization") : data;
        var (_, origin) = await Endpoint(db);
        var resource = origin + "/mcp/private";
        var id = auth.Text("clientId");
        var uri = auth.Text("redirectUri");
        var challenge = auth.Text("codeChallenge");
        var state = auth.Value("state");
        var entry = await Client(db, id);
        if (entry == null || auth.Text("responseType") != "code" || auth.Text("codeChallengeMethod") != "S256" ||
            !Regex.IsMatch(challenge, @"\A[a-zA-Z0-9_-]{43}\z") || auth.Text("scope") != Scope || auth.Text("resource") != resource ||
            state is not (null or string { Length: <= 1024 }) || !Redirect(uri) || !(entry.List("redirectUris").Contains(uri) || entry.Text("redirectUri") == uri)) throw Reject(400);
        if (entry.Text("ownerUserId") is { Length: > 0 } owner && owner != uid || consent && data.Text("profileId") is { Length: > 0 } profile && profile != uid) throw Reject(403);
        var registered = id.StartsWith("mcp_", StringComparison.Ordinal);
        if (!consent)
        {
            var token = registered ? await db.Table("integrationTokens").Find(Valid().Add("oauthClientId", id).Add("ownerUserId", uid).Add("scope", "mcp")).FirstOrDefaultAsync() : entry;
            return Results.Json(new { clientName = entry.Text("name"), profileName = user.Text("name"), groupName = (string?)null, redirectUri = uri, profileId = uid, accessMode = Mode(user, token?.Id() ?? "", true) });
        }
        var values = new Dictionary<string, string?> { { "iss", origin }, { "state", state as string } };
        if (data.Flag("approve"))
        {
            if (Mode(user) == "blocked") throw Reject(400);
            var token = registered ? (await Issue(db, user, "mcp", entry, uri, id)).Token : entry;
            var code = Secret("mcc_");
            await db.Table("mcpAuthorizations").InsertOneAsync(new Doc{{"_id",Hash(code)},{"kind","code"},{"clientId",id},{"tokenId",token.Id()},{"ownerUserId",uid},
                {"resource",resource},{"redirectUri",uri},{"challenge",challenge},{"expiresAt",DateTime.UtcNow.AddMinutes(5)},{"revoked",false}});
            values["code"] = code;
        }
        else values["error"] = "access_denied";
        ctx.Response.Headers.CacheControl = "no-store";
        return Results.Json(new { url = QueryHelpers.AddQueryString(uri, values) });
    }

    public static async Task<Doc?> Connection(IMongoDatabase db, Doc? grant)
    {
        if (grant == null) return null;
        var token = await db.Table("integrationTokens").Find(Valid().Add("_id", grant["tokenId"]).Add("ownerUserId", grant["ownerUserId"]).Add("scope", "mcp")).FirstOrDefaultAsync();
        return token != null && (token.Text("oauthClientId") is { Length: > 0 } id ? id : token.Id()) == grant.Text("clientId") ? token : null;
    }

    static async Task<IResult> Exchange(HttpContext ctx)
    {
        ctx.Response.Headers.CacheControl = "no-store";
        ctx.Response.Headers.Pragma = "no-cache";
        if (ctx.Request.ContentType?.Split(';')[0] != "application/x-www-form-urlencoded") return Error("invalid_request");
        var data = await ctx.Request.ReadFormAsync();
        var db = Realm(ctx);
        var id = data["client_id"].ToString();
        string? password = data["client_secret"].FirstOrDefault();
        var auth = ctx.Header("authorization");
        if (auth != "")
        {
            if (!auth.StartsWith("Basic ", StringComparison.OrdinalIgnoreCase) || password != null) return Error("invalid_request");
            try
            {
                var parts = Encoding.UTF8.GetString(Convert.FromBase64String(auth[6..])).Split(':', 2);
                if (parts.Length != 2) return Error("invalid_client");
                id = Uri.UnescapeDataString(parts[0]);
                password = Uri.UnescapeDataString(parts[1]);
            }
            catch (FormatException) { return Error("invalid_client"); }
        }
        if (await Client(db, id) == null) return Error("invalid_client");
        if (id.StartsWith("mcp_", StringComparison.Ordinal) ? password != null : password == null || (await Claim(ctx, db, password, id, "mcp"))?.Id() != id) return Error("unauthorized_client");
        var resource = (await Endpoint(db)).Origin + "/mcp/private";
        if (data["resource"] != resource) return Error("invalid_target");
        if (data.ContainsKey("scope") && data["scope"] != Scope) return Error("invalid_scope");
        var rows = db.Table("mcpAuthorizations");
        var now = DateTime.UtcNow;
        var match = new Doc { { "clientId", id }, { "resource", resource }, { "revoked", new Doc("$ne", true) }, { "expiresAt", new Doc("$gt", now) } };
        var access = Secret("mca_");
        var refresh = Secret("mcr_");
        var fields = new Doc { { "accessHash", Hash(access) }, { "refreshHash", Hash(refresh) }, { "accessExpiresAt", now.AddHours(1) } };
        DateTime expires;
        switch (data["grant_type"].ToString())
        {
            case "authorization_code":
                var verifier = data["code_verifier"].ToString();
                if (!Regex.IsMatch(verifier, @"\A[A-Za-z0-9._~-]{43,128}\z")) return Error();
                var code = await rows.FindOneAndDeleteAsync(match.Add("_id", Hash(data["code"].ToString())).Add("kind", "code")
                    .Add("challenge", Hash(verifier)).Add("redirectUri", data["redirect_uri"].ToString()));
                var token = await Connection(db, code);
                if (token == null) return Error();
                expires = DateTimeOffset.Parse(token.Text("expiresAtIso")).UtcDateTime;
                await rows.InsertOneAsync(fields.Add("_id", Guid.NewGuid().ToString()).Add("kind", "grant").Add("clientId", id).Add("resource", resource)
                    .Add("revoked", false).Add("tokenId", token.Id()).Add("ownerUserId", token["ownerUserId"]).Add("expiresAt", expires).Add("usedRefreshHashes", new BsonArray()));
                break;
            case "refresh_token":
                var old = Hash(data["refresh_token"].ToString());
                var grant = await rows.FindOneAndUpdateAsync(match.Add("kind", "grant").Add("refreshHash", old), new Doc { { "$set", fields }, { "$push", new Doc("usedRefreshHashes", old) } });
                if (grant == null)
                {
                    await rows.UpdateManyAsync(new Doc { { "clientId", id }, { "kind", "grant" }, { "usedRefreshHashes", old } }, new Doc("$set", new Doc("revoked", true)));
                    return Error();
                }
                if (await Connection(db, grant) == null) return Error();
                expires = grant["expiresAt"].ToUniversalTime();
                break;
            default: return Error("unsupported_grant_type");
        }
        return Results.Json(new { access_token = access, refresh_token = refresh, token_type = "Bearer", scope = Scope, expires_in = Math.Clamp((int)(expires - now).TotalSeconds, 0, 3600) });
    }
    public static void Register(WebApplication app)
    {
        app.MapPost("/integrations/mcp/authorization", (Func<HttpContext, Task<IResult>>)Authorize);
        app.MapPost("/integrations/mcp/consent", (Func<HttpContext, Task<IResult>>)Authorize);
        app.MapPost("/mcp/oauth/register", (Func<HttpContext, Task<IResult>>)RegisterClient);
        app.MapPost("/mcp/oauth/token", (Func<HttpContext, Task<IResult>>)Exchange);
        app.MapGet("/mcp/oauth/resource", async (HttpContext ctx) =>
        {
            var (_, origin) = await Endpoint(Realm(ctx));
            return Results.Json(new { resource = origin + "/mcp/private", authorization_servers = new[] { origin }, scopes_supported = new[] { Scope }, bearer_methods_supported = new[] { "header" } });
        });
        app.MapGet("/mcp/oauth/metadata", async (HttpContext ctx) =>
        {
            var (_, origin) = await Endpoint(Realm(ctx));
            return Results.Json(new
            {
                issuer = origin,
                authorization_endpoint = origin + "/mcp/authorize",
                token_endpoint = origin + "/api/mcp/oauth/token",
                registration_endpoint = origin + "/api/mcp/oauth/register",
                response_types_supported = new[] { "code" },
                grant_types_supported = Grants,
                token_endpoint_auth_methods_supported = new[] { "none", "client_secret_basic", "client_secret_post" },
                code_challenge_methods_supported = new[] { "S256" },
                scopes_supported = new[] { Scope },
                authorization_response_iss_parameter_supported = true
            });
        });
    }
}
