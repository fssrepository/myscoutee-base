using System.Security.Cryptography;
using System.Text;
using System.Text.RegularExpressions;
using Microsoft.AspNetCore.WebUtilities;
using Microsoft.Extensions.DependencyInjection;
using Microsoft.IdentityModel.JsonWebTokens;
using Microsoft.IdentityModel.Tokens;
using StackExchange.Redis;
namespace MyScoutee;

static class Identity
{
    public record Proof(Doc User, string Provider, bool Verified);
    static readonly HttpClient Http = new() { Timeout = TimeSpan.FromSeconds(5) };
    static readonly SemaphoreSlim Refresh = new(1, 1);
    static JsonWebKeySet? keys;
    static DateTime nextRefresh;
    static bool Flag(string key, bool fallback) => Env(key, fallback.ToString()).Equals("true", StringComparison.OrdinalIgnoreCase);
    static async Task Password(HttpContext ctx, string email, string raw)
    {
        if (!Flag("OPERATOR_BOOTSTRAP_ALLOW_INSECURE", !Production) && !ctx.Request.IsHttps &&
           !ctx.Header("X-Forwarded-Proto").Split(',')[0].Trim().Equals("https", StringComparison.OrdinalIgnoreCase)) throw Reject(426);
        var expected = Env("OPERATOR_BOOTSTRAP_PASSWORD_SHA256");
        if (email != Env("OPERATOR_USER").Trim().ToLowerInvariant() || email != Env("OPERATOR_BOOTSTRAP_EMAIL").Trim().ToLowerInvariant() ||
           !Regex.IsMatch(email, @"\Aoperator-[a-f0-9]{24}@deployment\.invalid\z") || !Regex.IsMatch(expected, @"\A[a-f0-9]{64}\z")) throw Reject(404);
        if (string.IsNullOrWhiteSpace(raw)) throw Reject(401);
        var redis = ctx.Databases().Redis.GetDatabase();
        RedisKey key = "login:bootstrap:" + Session.Digest(email + ":" + expected);
        if ((long)(await redis.StringGetAsync(key)) >= 5) throw Reject(429);
        if (!CryptographicOperations.FixedTimeEquals(SHA256.HashData(Encoding.UTF8.GetBytes(raw)), Convert.FromHexString(expected)))
        {
            var tx = redis.CreateTransaction();
            var attempts = tx.StringIncrementAsync(key);
            var expiry = tx.KeyExpireAsync(key, TimeSpan.FromMinutes(1), ExpireWhen.HasNoExpiry);
            await tx.ExecuteAsync();
            await expiry;
            if (await attempts > 5) throw Reject(429);
            throw Reject(401);
        }
        await redis.KeyDeleteAsync(key);
    }
    static async Task<JsonWebKeySet> Keys(CancellationToken cancel)
    {
        await Refresh.WaitAsync(cancel);
        try
        {
            if (keys == null || nextRefresh < DateTime.UtcNow)
            {
                keys = new JsonWebKeySet(await Http.GetStringAsync("https://www.googleapis.com/service_accounts/v1/jwk/securetoken@system.gserviceaccount.com", cancel));
                nextRefresh = DateTime.UtcNow.AddMinutes(15);
            }
            return keys;
        }
        finally { Refresh.Release(); }
    }
    static async Task<Doc> Firebase(HttpContext ctx)
    {
        var header = ctx.Header("Authorization");
        if (!header.StartsWith("Bearer ", StringComparison.OrdinalIgnoreCase) || header.Length > 16384) throw Reject(401);
        var row = await ctx.Db().Table("deploymentConfigurations").Find(new Doc("_id", "deployment-configuration")).Project<Doc>(new Doc("firebase", 1)).FirstOrDefaultAsync();
        var f = row.Object("firebase");
        string project;
        try
        {
            if (f.Flag("active"))
            {
                project = f.Text("projectId");
                var cfg = Doc.Parse(Credentials.Unseal("firebase-authentication-credential", f.Object("authenticationCredentialEnvelope")));
                if (cfg.Text("project_id") != project) throw Reject(401);
            }
            else if (Flag("FIREBASE_ENABLED", Production))
            {
                var path = Env("FIREBASE_SERVICE_ACCOUNT_PATH", Production ? "/run/secrets/firebase-service-account.json" : "../../secrets/firebase-service-account.json");
                project = Doc.Parse(await File.ReadAllTextAsync(path, ctx.RequestAborted)).Text("project_id");
            }
            else throw Reject(401);
            if (project == "") throw Reject(401);
            var token = header[7..].Trim();
            var handler = new JsonWebTokenHandler();
            if (!handler.CanReadToken(token)) throw Reject(401);
            var result = await handler.ValidateTokenAsync(token, new TokenValidationParameters
            {
                ValidIssuer = "https://securetoken.google.com/" + project,
                ValidAudience = project,
                ValidateIssuerSigningKey = true,
                ValidAlgorithms = [SecurityAlgorithms.RsaSha256],
                ClockSkew = TimeSpan.Zero,
                IssuerSigningKeys = (await Keys(ctx.RequestAborted)).GetSigningKeys()
            });
            if (!result.IsValid || result.SecurityToken is not JsonWebToken jwt || string.IsNullOrWhiteSpace(jwt.Kid)) throw Reject(401);
            var c = Doc.Parse(Encoding.UTF8.GetString(WebEncoders.Base64UrlDecode(jwt.EncodedPayload)));
            var now = DateTimeOffset.UtcNow.ToUnixTimeSeconds();
            if (c.Text("sub").Length is < 1 or > 128 || c.Text("aud") != project || c.GetValue("iat", 0).ToInt64() <= 0 ||
               c["iat"].ToInt64() > now || c.GetValue("auth_time", 0).ToInt64() > now) throw Reject(401);
            return c;
        }
        catch (Exception e) when (e is SecurityTokenException or HttpRequestException or UnauthorizedAccessException or IOException or FormatException or InvalidCastException or ArgumentException) { throw Reject(401); }
    }
    static string Initials(string name)
    {
        var words = Regex.Matches(name.Split('@')[0], "[a-zA-Z0-9]+");
        if (words.Count == 0) return "U";
        var a = words[0].Value;
        return (words.Count == 1 ? a[..Math.Min(2, a.Length)] : a[..1] + words[1].Value[..1]).ToUpperInvariant();
    }
    static Doc Account(string id, string email, string name, bool op)
    {
        static Doc Zeros(string fields) => new(fields.Split(' ').Select(key => new BsonElement(key, 0)));
        var activity = Zeros("game chats invitations events hosting cars accommodation supplies tickets contacts feedback adminJobs adminMetrics notifications");
        var chat = Zeros("all event subEvent group service appSupport groupSupport contacts campaign cases");
        chat["supportCases"] = Zeros("pending warned picked solved blocked all");
        activity["chat"] = chat;
        activity["event"] = Zeros("all active pending invitations hosting drafts trash watchlist");
        activity["asset"] = Zeros("cars accommodation supplies tickets carsPending accommodationPending suppliesPending");
        activity["feedbackCounts"] = Zeros("ownEvents pending feedbacked removed");
        var user = new Doc{{"syncKey",Guid.NewGuid().ToString()},{"userId",id},{"email",email},{"name",name},{"initials",Initials(name==""?email:name)},
       {"gender",""},{"status","A"},{"profileFormVersion",0},{"completion",0},{"operator",op},{"activities",activity}};
        if (op)
        {
            user["name"] = name == "" ? "Operator" : name;
            user["profileStatus"] = "public";
            user["hostTier"] = "Operator";
            user["statusText"] = "Operator workspace";
        }
        else
        {
            user["profileStatus"] = "onboarding";
            user["deletedAtIso"] = Iso();
        }
        return user;
    }
    public static async Task<Proof?> Login(HttpContext ctx, Doc data)
    {
        if (data.Text("provider").Length > 32) throw Reject(400);
        var password = data.Value("email") != null || data.Value("password") != null;
        if (ctx.IsDemo())
        {
            if (password) throw Reject(400);
            return null;
        }
        var db = ctx.Db();
        var fields = new Doc();
        var verified = false;
        var name = "";
        string email, provider;
        if (password)
        {
            email = data.Text("email").ToLowerInvariant();
            if (data.GetValue("password", "") is not BsonString raw || raw.Value.Length > 512 || email.Length > 254 || email != "" && !Regex.IsMatch(email, @"\A[^\s@]+@[^\s@]+\z")) throw Reject(400);
            await Password(ctx, email, raw.Value);
            provider = "password";
        }
        else
        {
            var c = await Firebase(ctx);
            email = (c.Text("email") is { Length: > 0 } address ? address : c.Text("sub") + "@firebase.local").ToLowerInvariant();
            name = c.Text("name"); verified = c.Flag("email_verified");
            var ids = c.Object("firebase").Object("identities");
            foreach (var key in new[] { "facebook", "google" })
                if (ids.List(key + ".com").FirstOrDefault() is BsonString s && s.Value != "") fields[key + "Id"] = s;
            fields["firebaseUid"] = c.Text("sub");
            provider = fields.Contains("googleId") ? "google" : fields.Contains("facebookId") ? "facebook" : "firebase";
        }
        var id = NameUuid(email);
        var cfg = await ctx.RequestServices.GetRequiredService<Catalog>().Settings(db);
        var op = Env("OPERATOR_USER").Split(',', StringSplitOptions.TrimEntries).Contains(email, StringComparer.OrdinalIgnoreCase);
        var admin = cfg.Flag("adminAccessEnabled") && cfg.List("adminEmails").Contains(email);
        if ((admin || op) && !password && !verified) throw Reject(401);
        var match = new BsonArray { new Doc("email", email), new Doc("userId", id) };
        foreach (var kv in fields) match.Add(new Doc(kv.Name, kv.Value));
        if (admin) match.Add(new Doc("userId", email));
        var users = db.Table("users");
        var matches = await users.Find(new Doc("$or", match)).Limit(2).ToListAsync();
        if (matches.Count > 1) throw Reject(401);
        var u = matches.FirstOrDefault();
        if (u == null)
        {
            u = Account(id, email, name, op).Merge(fields);
            try { await users.InsertOneAsync(u); }
            catch (MongoWriteException e) when (e.WriteError.Category == ServerErrorCategory.DuplicateKey)
            {
                u = await users.Find(new Doc { { "userId", id }, { "email", email } }).FirstOrDefaultAsync() ?? throw Reject(401);
            }
        }
        if (password) fields = new Doc{{"operator",true},{"hostTier","Operator"},{"statusText","Operator workspace"},{"status","A"},{"profileStatus","public"},
      {"name",u.Text("name")==""?"Operator":u.Text("name")},{"initials",u.Text("initials")==""?Initials(email):u.Text("initials")}};
        else fields["email"] = email;
        var patch = new Doc(fields.Elements.Where(kv => u.GetValue(kv.Name, BsonNull.Value) != kv.Value));
        var update = new Doc();
        if (patch.ElementCount > 0) update["$set"] = patch;
        if (password && u.Text("deletedAtIso") != "") update["$unset"] = new Doc("deletedAtIso", "");
        if (update.ElementCount > 0) u = await users.FindOneAndUpdateAsync(new Doc("_id", u["_id"]), update, new FindOneAndUpdateOptions<Doc> { ReturnDocument = ReturnDocument.After });
        return new(u, provider, verified);
    }
    public static async Task<object> Issue(IMongoCollection<Doc> states, Proof proof, string sid)
    {
        var user = proof.User;
        var id = user.Text("userId");
        static string Encode(string s) => WebEncoders.Base64UrlEncode(Encoding.UTF8.GetBytes(s));
        var accessToken = Encode(id) + "." + Encode(sid) + "." + Convert.ToHexStringLower(RandomNumberGenerator.GetBytes(32));
        var expires = DateTime.UtcNow.AddHours(8);
        var patch = new Doc { { "activeSessions.$.accessTokenHash", Session.Digest(accessToken) }, { "activeSessions.$.accessTokenExpiresAt", expires }, { "activeSessions.$.emailVerified", proof.Verified } };
        if ((await states.UpdateOneAsync(new Doc { { "_id", id }, { "activeSessions.sessionId", sid } }, new Doc("$set", patch))).MatchedCount == 0) throw Reject(401);
        var email = user.Text("email");
        var name = user.Text("name") is { Length: > 0 } label ? label : email == "" ? id : email;
        return new
        {
            sessionId = sid,
            accessToken,
            expiresAt = expires.ToString("yyyy-MM-dd'T'HH:mm:ss.fff'Z'"),
            profile = new
            {
                id,
                email,
                name,
                initials = user.Text("initials") is { Length: > 0 } initials ? initials : name[..1].ToUpperInvariant(),
                imageUrl = user.List("images").OfType<BsonString>().FirstOrDefault(s => s.Value.Trim() != "")?.Value
            }
        };
    }
}
