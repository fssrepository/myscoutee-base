using System.Net.Http.Json;
using System.Security.Cryptography;
using System.Text.Json;
using System.Text.RegularExpressions;
using Microsoft.AspNetCore.WebUtilities;
using Microsoft.IdentityModel.JsonWebTokens;
using Microsoft.IdentityModel.Tokens;
namespace MyScoutee;

sealed class FirebaseDeliveryFailure(string code) : Exception("Firebase delivery failed")
{
    public bool InvalidDevice => code is "UNREGISTERED" or "INVALID_ARGUMENT";
}
sealed class Firebase
{
    const string OAuth = "https://oauth2.googleapis.com/token";
    const string Label = "operator.configuration.firebase.test.";
    static readonly HttpClient Http = new(new HttpClientHandler { UseProxy = false, AllowAutoRedirect = false }) { Timeout = TimeSpan.FromSeconds(10) };
    readonly HttpClient client;
    readonly Doc account;
    readonly string project;
    DateTime expires;
    string token = "";
    public Firebase(string id, string raw, HttpClient? transport = null)
    {
        client = transport ?? Http;
        using var json = JsonDocument.Parse(raw);
        account = ReadValue(json.RootElement) as Doc ?? throw Reject(400);
        project = id == "" ? account.Text("project_id") : id;
        if (!Regex.IsMatch(project, @"^[a-zA-Z0-9._:-]+\z") || project is "." or ".." || account.Text("project_id") is { Length: > 0 } expected && project != expected || account.Text("type") != "service_account" || account.Text("client_email") == "") throw Reject(400);
    }
    static async Task<Doc> Response(HttpResponseMessage res, CancellationToken cancel)
    {
        if (!res.IsSuccessStatusCode)
        {
            using var error = JsonDocument.Parse(await res.Content.ReadAsByteArrayAsync(cancel));
            var code = (ReadValue(error.RootElement) as Doc).Object("error").List("details").OfType<Doc>()
                .Select(detail => detail.Text("errorCode")).FirstOrDefault(value => value != "");
            if (code != null) throw new FirebaseDeliveryFailure(code);
            res.EnsureSuccessStatusCode();
        }
        using var json = JsonDocument.Parse(await res.Content.ReadAsByteArrayAsync(cancel));
        return ReadValue(json.RootElement) as Doc ?? throw Reject(503);
    }
    async Task<string> Access(CancellationToken cancel)
    {
        var now = DateTime.UtcNow;
        if (now < expires) return token;
        using var rsa = RSA.Create();
        rsa.ImportFromPem(account.Text("private_key"));
        var key = new RsaSecurityKey(rsa) { KeyId = account.Text("private_key_id") };
        var assertion = new JsonWebTokenHandler().CreateToken(new SecurityTokenDescriptor
        {
            Issuer = account.Text("client_email"),
            Audience = OAuth,
            IssuedAt = now,
            Expires = now.AddHours(1),
            Claims = new Dictionary<string, object> { { "scope", "https://www.googleapis.com/auth/cloud-platform" } },
            SigningCredentials = new SigningCredentials(key, SecurityAlgorithms.RsaSha256)
        });
        using var form = new FormUrlEncodedContent(new Dictionary<string, string> { { "grant_type", "urn:ietf:params:oauth:grant-type:jwt-bearer" }, { "assertion", assertion } });
        using var response = await client.PostAsync(OAuth, form, cancel);
        var data = await Response(response, cancel);
        token = data.Text("access_token");
        if (token == "") throw Reject(503);
        expires = now.AddSeconds(Math.Min(data.CountOf("expires_in"), 3600) - 60);
        return token;
    }
    async Task<Doc> Call(string url, CancellationToken cancel, object? data = null, string? origin = null)
    {
        using var req = new HttpRequestMessage(data == null ? HttpMethod.Get : HttpMethod.Post, url);
        if (origin != null)
        {
            req.Headers.Add("Origin", origin);
            req.Headers.Referrer = new Uri(origin + "/");
        }
        else req.Headers.Authorization = new System.Net.Http.Headers.AuthenticationHeaderValue("Bearer", await Access(cancel));
        if (data != null) req.Content = JsonContent.Create(data);
        using var res = await client.SendAsync(req, cancel);
        return await Response(res, cancel);
    }
    public async Task Send(object payload, CancellationToken cancel)
    {
        var sent = await Call("https://fcm.googleapis.com/v1/projects/" + project + "/messages:send", cancel, new { message = payload });
        if (!sent.Text("name").StartsWith("projects/" + project + "/messages/", StringComparison.Ordinal)) throw Reject(503);
    }
    async Task<bool> Verify(Doc c, string kind, Doc q, string title, string? notice, CancellationToken cancel)
    {
        if ("apiKey messagingSenderId appId authDomain".Split(' ').Any(k => c.Text(k) == "") || c.Text("appId") is "." or "..") return false;
        var actual = await Call("https://firebase.googleapis.com/v1beta1/projects/" + project + "/webApps/" + Uri.EscapeDataString(c.Text("appId")) + "/config", cancel);
        foreach (var k in "apiKey messagingSenderId appId storageBucket measurementId projectId projectNumber".Split(' '))
        {
            var expected = k switch { "projectId" => project, "projectNumber" => c.Text("messagingSenderId"), _ => c.Text(k) };
            if (expected != "" && expected != actual.Text(k) && !(k == "storageBucket" && actual.Text(k) == "")) return false;
        }
        if (kind == "messaging")
        {
            var raw = WebEncoders.Base64UrlDecode(c.Text("vapidKey").TrimEnd('='));
            if (raw.Length != 65 || raw[0] != 4) return false;
            using var key = ECDsa.Create(new ECParameters { Curve = ECCurve.NamedCurves.nistP256, Q = new ECPoint { X = raw[1..33], Y = raw[33..] } });
            foreach (var target in new[] { q.Text("browserReadinessToken"), q.Text("destinationToken") }.Distinct()) if (target != "") await Send(new { token = target, notification = new { title, body = notice }, data = new { operator_capability_test = "true" } }, cancel);
            return true;
        }
        const string api = "https://identitytoolkit.googleapis.com/";
        var admin = api + "v2/projects/" + project;
        var config = await Call(admin + "/config?fields=name,authorizedDomains,signIn(email(enabled,passwordRequired))", cancel);
        if (!config.List("authorizedDomains").Any(d => d.IsString && d.AsString.Trim().TrimEnd('.').Equals(c.Text("authDomain").TrimEnd('.'), StringComparison.OrdinalIgnoreCase)) || !config.Object("signIn").Object("email").Flag("enabled")) return false;
        var provider = await Call(admin + "/defaultSupportedIdpConfigs/google.com?fields=name,enabled,clientId", cancel);
        if (!provider.Flag("enabled") || provider.Text("clientId") == "" || !provider.Text("name").EndsWith("/defaultSupportedIdpConfigs/google.com")) return false;
        var origin = "https://" + c.Text("authDomain");
        var auth = await Call(api + "v1/accounts:createAuthUri?key=" + Uri.EscapeDataString(c.Text("apiKey")), cancel, new { providerId = "google.com", continueUri = origin + "/entry" }, origin);
        if (auth.Text("providerId") != "google.com" || auth.Text("authUri") == "" || auth.Text("sessionId") == "") return false;
        await Call(api + "v1/projects/" + project + "/accounts:lookup", cancel, new { localId = new[] { "myscoutee-operator-capability-test" } });
        return true;
    }
    public static async Task<IResult?> Change(HttpContext ctx, Doc doc)
    {
        var f = doc.Object("firebase");
        var testedAt = Iso();
        async Task Save()
        {
            var match = new Doc { { "_id", doc["_id"] }, { "version", doc["version"] } };
            var changes = new Doc { { "firebase", f }, { "updatedAt", testedAt } };
            var result = await ctx.Db().Table("deploymentConfigurations").UpdateOneAsync(match, new Doc { { "$set", changes }, { "$inc", new Doc("version", 1) } }, cancellationToken: ctx.RequestAborted);
            if (result.MatchedCount != 1) throw Reject(409);
            doc["updatedAt"] = testedAt;
        }
        if (ctx.Request.Path.Value!.EndsWith("/activate"))
        {
            if (ctx.IsDemo() || Deployment.FirebaseView(f)["readyToActivate"] is not true) throw Reject(409);
            foreach (var k in Deployment.Kinds) Credentials.Unseal("firebase-" + k + "-credential", f.Object(k + "CredentialEnvelope"));
            f["active"] = true; f["activatedAt"] = testedAt;
            await Save();
            return null;
        }
        var q = await ctx.Body();
        var kind = q.Text("kind");
        var name = kind switch { "FIREBASE_AUTHENTICATION" => "authentication", "FIREBASE_MESSAGING" => "messaging", _ => throw Reject(400) };
        if (q.Text("browserReadinessToken").Length > 4096 || q.Text("destinationToken").Length > 4096 || q.Text("browserAppId").Length > 256) throw Reject(400);
        var success = false;
        var reason = ctx.IsDemo() ? "demo" : name + ".unavailable";
        if (!ctx.IsDemo() && f.Text("projectId") != "" && f.Value(name + "CredentialEnvelope") != null)
        {
            var c = f.Object("publicClient");
            if (name == "messaging" && (q.Text("browserReadinessToken") == "" || q.Text("browserAppId") == "" || q.Text("browserAppId") != c.Text("appId") || q.GetValue("browserConfigurationRevision", BsonNull.Value) is not BsonInt32 rev || rev.Value != f.CountOf("revision"))) reason = name + ".proof";
            else
            {
                try
                {
                    var client = new Firebase(f.Text("projectId"), Credentials.Unseal("firebase-" + name + "-credential", f.Object(name + "CredentialEnvelope")));
                    success = await client.Verify(c, name, q, doc.Object("branding").Text("productName"), await Catalog.Message(ctx, Label + "messaging.success"), ctx.RequestAborted);
                }
                catch (Exception) when (!ctx.RequestAborted.IsCancellationRequested) { success = false; }
                reason = name + (success ? ".success" : ".failed");
            }
            f[name + "TestedRevision"] = success ? new BsonInt32(f.CountOf("revision")) : BsonNull.Value;
            f[name + "TestedAt"] = success ? new BsonString(testedAt) : BsonNull.Value;
            if (!success) { f["active"] = false; f["activatedAt"] = BsonNull.Value; }
            await Save();
        }
        return Results.Json(new { kind, success, testedAt, message = await Catalog.Message(ctx, Label + reason), firebase = ctx.IsDemo() ? null : Deployment.FirebaseView(f) });
    }
}
