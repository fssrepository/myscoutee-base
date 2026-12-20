using System.Net;
using System.Security.Cryptography;
using System.Text;
using System.Text.Json;
using System.Text.RegularExpressions;
using Microsoft.AspNetCore.Builder;
using Microsoft.AspNetCore.Http.Features;
using Microsoft.AspNetCore.WebUtilities;
using Microsoft.IdentityModel.JsonWebTokens;
using Microsoft.IdentityModel.Tokens;
namespace MyScoutee;

public static class Delegation
{
    const string Prefix = "X-MyScoutee-Authorization-";
    internal const string Actor = "DelegatedActor";
    internal const string Media = "DelegatedMedia";
    static string Config(string name) => Env("MYSCOUTEE_DELEGATION_" + name);
    static readonly Doc Spec = Doc.Parse(File.ReadAllText(Path.Combine(AppContext.BaseDirectory, "../../resources/accounts/delegation.json")));
    static readonly JsonWebTokenHandler Jwt = new();
    static bool IsPublic(string path, string method) => Spec.List("publicActions").Contains(path) || (method is "GET" or "HEAD" && Spec.List("publicReads").Contains(path));
    static string Target(HttpContext ctx)
    {
        var uri = ctx.Features.Get<IHttpRequestFeature>()?.RawTarget ?? "";
        if (uri.Length > 4096 || !uri.StartsWith('/') || uri.StartsWith("//") || uri.Any(c => c <= ' ' || c is '\\' or '#' or '\u007f')) throw Reject(400);
        return uri;
    }
    static string MediaMode(HttpContext ctx) => ctx.Request.Cookies["myscoutee_media_session"]?.StartsWith("demo.") == true ? "DEMO" : "REAL";
    static async Task Issue(HttpContext ctx, Doc clients, SigningCredentials signer)
    {
        string Value(string key) => ctx.Header(Prefix + key);
        var client = Value("Client"); var method = Value("Method"); var nonce = Value("Nonce"); var token = Value("Token"); var policy = clients.Object(client);
        var audience = "assembly:public:" + client; var path = ctx.Request.Path.Value!;
        if (!HttpMethods.IsPost(ctx.Request.Method) || token == "" || !CryptographicOperations.FixedTimeEquals(Encoding.UTF8.GetBytes(token), Encoding.UTF8.GetBytes(policy.Text("token"))) || !policy.List("audiences").Contains(audience) || method is not ("GET" or "HEAD" or "POST" or "PUT" or "PATCH" or "DELETE" or "OPTIONS") || !IPAddress.TryParse(Value("Peer"), out _) || !Regex.IsMatch(nonce, @"\A[A-Za-z0-9_-]{43}\z") || !Spec.Object("services").List(client).Any(s => ctx.Request.Path.StartsWithSegments(s.AsString))) throw Reject(401);
        var mode = ctx.IsDemo() ? "DEMO" : "REAL";
        string? actor = null, mediaUserId = null;
        if (path == "/media/private")
        {
            mediaUserId = (await MediaSession.Viewer(ctx)).User.Text("userId");
            mode = MediaMode(ctx);
        }
        else if (!IsPublic(path, method))
        {
            var u = await Session.Identify(ctx); var authorities = new List<string>();
            if (u.Flag("admin")) authorities.Add("A");
            if (u.Flag("operator")) authorities.Add("O");
            var now = DateTimeOffset.UtcNow.ToUnixTimeSeconds();
            var payload = new { iss = Spec.Text("issuer"), sub = u.Text("userId"), aud = new[] { audience }, iat = now, nbf = now, exp = now + 30, jti = Guid.NewGuid().ToString(), account = u.Text("accountUserId"), workspace = u.Text("workspaceGroupId"), account_present = u.GetValue("accountUserId", BsonNull.Value).IsString, workspace_present = u.GetValue("workspaceGroupId", BsonNull.Value).IsString, email = u.Text("email"), authority_version = 1, authorities, mode, method, path = Target(ctx), body_sha256 = Session.Digest(nonce) };
            actor = Jwt.CreateToken(JsonSerializer.Serialize(payload), signer);
        }
        ctx.Response.Headers.CacheControl = "no-store";
        await ctx.Response.WriteAsJsonAsync(new { mode, actor, mediaUserId });
    }
    public static void UseDelegation(this WebApplication app, string assembly)
    {
        var rsa = RSA.Create(); rsa.ImportSubjectPublicKeyInfo(Convert.FromBase64String(Config("PUBLIC_KEY")), out _);
        if (rsa.KeySize < 2048) throw new InvalidOperationException("Invalid delegation key");
        if (assembly == "identity")
        {
            var signingKey = RSA.Create(); signingKey.ImportPkcs8PrivateKey(Convert.FromBase64String(Config("PRIVATE_KEY")), out _);
            if (!rsa.ExportSubjectPublicKeyInfo().SequenceEqual(signingKey.ExportSubjectPublicKeyInfo())) throw new InvalidOperationException("Mismatched delegation key");
            var signer = new SigningCredentials(new RsaSecurityKey(signingKey), SecurityAlgorithms.RsaSha256);
            var clients = Doc.Parse(Config("CLIENTS_JSON"));
            app.Use(async (ctx, next) =>
            {
                if (ctx.Request.Headers.Keys.Any(k => k.StartsWith(Prefix, StringComparison.OrdinalIgnoreCase))) await Issue(ctx, clients, signer);
                else await next(ctx);
            });
            return;
        }
        var uri = new Uri(Config("URL")); var token = Config("CLIENT_TOKEN");
        if (uri.Scheme != "https" && !(uri.Scheme == "http" && Config("ALLOW_INSECURE_HTTP") == "true") || uri.UserInfo != "" || uri.PathAndQuery != "/" || uri.Fragment != "" || token == "") throw new InvalidOperationException("Invalid delegation service");
        var origin = uri.GetLeftPart(UriPartial.Authority);
        var http = new HttpClient(new SocketsHttpHandler { UseProxy = false, UseCookies = false, AllowAutoRedirect = false, ConnectTimeout = TimeSpan.FromSeconds(1) }) { Timeout = TimeSpan.FromSeconds(3), MaxResponseContentBufferSize = 32768 };
        var validation = new TokenValidationParameters
        {
            ValidIssuer = Spec.Text("issuer"),
            ValidAudience = "assembly:public:" + assembly,
            ValidateIssuer = true,
            ValidateAudience = true,
            ValidateLifetime = true,
            ValidateIssuerSigningKey = true,
            IssuerSigningKey = new RsaSecurityKey(rsa),
            ValidAlgorithms = [SecurityAlgorithms.RsaSha256],
            ClockSkew = TimeSpan.Zero
        };
        app.Use(async (ctx, next) =>
        {
            var path = ctx.Request.Path.Value!;
            if (path != "/health" && !path.StartsWith("/_internal/"))
            {
                try { await Authorize(ctx, assembly, path, origin, http, token, validation); }
                catch (Exception e) when (e is HttpRequestException or JsonException or TaskCanceledException or SecurityTokenException or FormatException) { throw Reject(503); }
            }
            await next(ctx);
        });
    }

    static async Task Authorize(HttpContext ctx, string assembly, string path, string origin, HttpClient http, string token, TokenValidationParameters validation)
    {
        var uri = Target(ctx); var method = ctx.Request.Method; var nonce = WebEncoders.Base64UrlEncode(RandomNumberGenerator.GetBytes(32));
        using var request = new HttpRequestMessage(HttpMethod.Post, origin + uri);
        var length = 0;
        foreach (var field in Spec.List("headers"))
        {
            var name = field.AsString; var value = ctx.Header(name);
            if (value == "" && ctx.WebSockets.IsWebSocketRequest)
            {
                value = name switch { "authorization" when ctx.Param("token") != "" => "Bearer " + ctx.Param("token"), "x-demo-user-id" => ctx.Param("userId"), "x-app-session-id" => ctx.Param("sessionId"), _ => "" };
            }
            if (value == "") continue;
            length += name.Length + value.Length;
            if (length > 32768 || value.Any(char.IsControl)) throw Reject(400);
            request.Headers.TryAddWithoutValidation(name, value);
        }
        request.Headers.Add(Prefix + "Client", assembly); request.Headers.Add(Prefix + "Token", token);
        request.Headers.Add(Prefix + "Method", method); request.Headers.Add(Prefix + "Nonce", nonce);
        request.Headers.Add(Prefix + "Peer", ctx.Connection.RemoteIpAddress!.ToString());
        using var response = await http.SendAsync(request, ctx.RequestAborted);
        if ((int)response.StatusCode != 200) throw Reject((int)response.StatusCode is 401 or 403 ? (int)response.StatusCode : 503);
        using var data = JsonDocument.Parse(await response.Content.ReadAsByteArrayAsync(ctx.RequestAborted));
        var result = ReadValue(data.RootElement).AsBsonDocument;
        var mode = result.Text("mode");
        if (path == "/media/private")
        {
            var uid = result.Text("mediaUserId"); if (uid == "" || mode != MediaMode(ctx)) throw Reject(401);
            var db = mode == "DEMO" ? ctx.Databases().Demo : ctx.Databases().Real;
            ctx.Items[Media] = await MediaSession.Profile(ctx, db, uid);
            return;
        }
        if (mode != (ctx.IsDemo() ? "DEMO" : "REAL")) throw Reject(403);
        if (IsPublic(path, method)) return;
        var checkedToken = await Jwt.ValidateTokenAsync(result.Text("actor"), validation);
        if (!checkedToken.IsValid || checkedToken.SecurityToken is not JsonWebToken proof || proof.Audiences.Count() != 1) throw Reject(503);
        using var raw = JsonDocument.Parse(WebEncoders.Base64UrlDecode(proof.EncodedPayload)); var c = ReadValue(raw.RootElement).AsBsonDocument;
        if (string.IsNullOrEmpty(proof.Subject) || string.IsNullOrEmpty(proof.Id) || proof.IssuedAt > DateTime.UtcNow.AddSeconds(2) || proof.ValidFrom == DateTime.MinValue || proof.ValidTo - proof.IssuedAt > TimeSpan.FromSeconds(30) || c.Text("mode") != mode || c.Text("method") != method || c.Text("path") != uri || c.Text("body_sha256") != Session.Digest(nonce) || c.CountOf("authority_version") != 1) throw Reject(503);
        var user = new Doc { { "userId", proof.Subject }, { "email", c.Text("email") } };
        if (c.Flag("account_present")) user["accountUserId"] = c.Text("account");
        if (c.Flag("workspace_present")) user["workspaceGroupId"] = c.Text("workspace");
        var fields = path switch
        {
            "/activities/chats/devices" => "devices",
            "/notifications" or "/notifications/sync" => "notifications",
            _ when path.StartsWith("/activities/chats") => "chats",
            _ => null
        };
        if (fields != null)
        {
            var projection = Spec.Object("profileFields").Object(fields);
            var profile = await ctx.Db().Table("users").Find(new Doc("userId", proof.Subject)).Project<Doc>(projection).FirstOrDefaultAsync(ctx.RequestAborted) ?? throw Reject(401);
            user.Merge(profile);
        }
        user["admin"] = c.List("authorities").Contains("A"); user["operator"] = c.List("authorities").Contains("O");
        ctx.Items[Actor] = user;
    }
}
