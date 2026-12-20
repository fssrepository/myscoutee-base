using System.Security.Cryptography;
using System.Text;
using System.Text.Json;
using static MyScoutee.IntegrationSettings;
using static MyScoutee.Jobs;
namespace MyScoutee;

public static class Events
{
    static JsonElement Read(string file) => JsonSerializer.Deserialize<JsonElement>(File.ReadAllText(Path.Combine(AppContext.BaseDirectory, "../../resources/integrations/" + file + ".json")));
    static readonly JsonElement Definition = Read("operator.attention");
    static readonly JsonElement Errors = Read("event-errors");
    static Doc Queue() => new() { { "protocol", "mcp-events" }, { "status", new Doc("$in", new BsonArray { "PENDING", "RETRY", "SENDING" }) } };
    static IResult Error(string key, string reason)
    {
        var parts = Errors.GetProperty(key); var code = parts[0].GetInt32();
        return Results.Json(new { error = new { code, message = parts[1].GetString(), data = new Dictionary<string, string> { { code == -32013 ? "limit" : "reason", reason } } } });
    }
    public static async Task<bool> Full(IMongoDatabase db, string uid, int extra = 0)
    {
        var where = Queue();
        foreach (var limit in new[] { 10000, 1000 })
        {
            if (limit == 1000) where["ownerUserId"] = uid;
            if (await db.Table("integrationWebhookDeliveries").CountDocumentsAsync(where, new CountOptions { Limit = limit }) + extra >= limit) return true;
        }
        return false;
    }
    static async Task<bool> Allowed(IMongoDatabase db, Doc s)
    {
        var origin = (await Endpoint(db)).Origin;
        var grant = await db.Table("mcpAuthorizations").Find(new Doc { { "_id", s["grantId"] }, { "ownerUserId", s["ownerUserId"] }, { "tokenId", s["tokenId"] }, { "clientId", s["clientId"] }, { "kind", "grant" }, { "resource", origin + "/mcp/private" }, { "revoked", new Doc("$ne", true) }, { "expiresAt", new Doc("$gt", DateTime.UtcNow) } }).FirstOrDefaultAsync();
        if (await OAuth.Connection(db, grant) == null) return false;
        var u = await db.Table("users").Find(new Doc("userId", s["ownerUserId"])).FirstOrDefaultAsync();
        return Active(u) && u.Flag("operator") && u.Text("workspaceGroupId") == "" && Mode(u, s.Text("tokenId"), true) == "full";
    }
    public static async Task<IResult> Handle(HttpContext ctx, Doc user, string access, Doc? grant)
    {
        if (grant == null) throw Reject(403);
        var db = ctx.Db(); var can = access == "full" && user.Flag("operator");
        if (HttpMethods.IsGet(ctx.Request.Method)) return Results.Json(new { result = new { events = can ? new[] { Definition } : Array.Empty<JsonElement>() } });
        var add = ctx.Request.Path.Value!.EndsWith("/subscribe");
        if (add && access != "full") return Error("denied", "access_denied");
        if (ctx.Request.ContentLength > 65536) throw Reject(400);
        var q = await ctx.Body();
        var d = q.Object("delivery"); var args = q.Object("arguments"); var resource = args.Text("resourceId");
        if (q.Text("name") != "operator.attention" || d.Text("mode") != "webhook" || args.ElementCount != 1 || resource.Length is < 1 or > 200 || args["resourceId"].AsString != resource) return Error("invalid", "invalid_arguments");
        var url = d.Text("url"); if (!Callback.Address(url) || d["url"].AsString != url) return Error("invalid", "invalid_callback_url");
        var secret = d.Text("secret");
        if (add) try { Callback.Key(secret); if (d["secret"].AsString != secret) throw new FormatException(); } catch (FormatException) { return Error("invalid", "invalid_signing_secret"); }
        if (!q.GetValue("cursor", BsonNull.Value).IsBsonNull) return Error("invalid", "replay_not_supported");
        var uid = user.Text("userId");
        var identity = new[] { uid, grant.Text("tokenId"), grant.Text("clientId"), url, "operator.attention", resource };
        var sid = "sub_" + Hash(string.Concat(identity.Select(s => s.Length + ":" + s)));
        var rows = db.Table("mcpEventSubscriptions");
        var old = await rows.Find(new Doc("_id", sid)).FirstOrDefaultAsync();
        var where = new Doc { { "_id", sid }, { "version", old?.GetValue("version", BsonNull.Value) ?? BsonNull.Value } };
        var now = DateTime.UtcNow;
        if (!add)
        {
            if (old != null)
            {
                var fields = new Doc { { "enabled", false }, { "generation", Guid.NewGuid().ToString() }, { "deleteAfter", now.AddDays(7) } };
                if ((await rows.UpdateOneAsync(where, new Doc { { "$set", fields }, { "$inc", new Doc("version", 1) }, { "$unset", new Doc { { "secret", "" }, { "previousSecret", "" }, { "verifiedUntil", "" } } } })).MatchedCount == 0) return Error("conflict", "conflict");
            }
            return Results.Json(new { result = new { } });
        }
        if (!can || resource != "node") return Error("denied", "access_denied");
        if (await Full(db, uid)) return Error("queue", "pending_deliveries");
        var ttl = q.GetValue("ttlMs", 86400000);
        if (!(ttl.IsInt32 || ttl.IsInt64) || ttl.ToInt64() < 1) return Error("invalid", "invalid_ttl");
        var live = old.Flag("enabled") && old!.GetValue("expiresAt", BsonNull.Value) is BsonDateTime expiry && expiry.ToUniversalTime() > now;
        async Task<bool> Limited() => !live && await rows.CountDocumentsAsync(new Doc { { "ownerUserId", uid }, { "enabled", true }, { "expiresAt", new Doc("$gt", DateTime.UtcNow) } }, new CountOptions { Limit = 100 }) >= 100;
        if (await Limited()) return Error("limit", "subscriptions");
        var filter = new Doc { { "ownerUserId", uid }, { "tokenId", grant["tokenId"] }, { "clientId", grant["clientId"] }, { "callbackUrl", url }, { "secretHash", Hash(secret) }, { "enabled", true } };
        var row = new Doc { { "_id", sid }, { "grantId", grant["_id"] }, { "name", "operator.attention" }, { "resourceId", "node" }, { "truncated", false }, { "secret", Credentials.Seal("mcp-events/" + sid, secret) }, { "version", (old?.GetValue("version", -1).ToInt64() ?? -1) + 1 } }.Merge(filter);
        filter["verifiedUntil"] = new Doc("$gt", now);
        var cached = await rows.Find(filter).FirstOrDefaultAsync();
        if (cached != null) row["verifiedUntil"] = cached["verifiedUntil"];
        else
        {
            var redis = ctx.Databases().Redis.GetDatabase();
            var gate = "mcp:verify:" + DateTimeOffset.UtcNow.ToUnixTimeSeconds();
            if (await redis.StringIncrementAsync(gate) > 4) return Error("throttle", "callback_rate");
            await redis.KeyExpireAsync(gate, TimeSpan.FromSeconds(2));
            var challenge = Guid.NewGuid().ToString() + Guid.NewGuid().ToString();
            try
            {
                var (code, body) = await Callback.Send(url, sid, "msg_verification_" + Guid.NewGuid(), [secret], JsonSerializer.Serialize(new { type = "verification", challenge }));
                if (code < 200 || code >= 300 || !CryptographicOperations.FixedTimeEquals(Encoding.UTF8.GetBytes(JsonSerializer.Deserialize<JsonElement>(body).GetProperty("challenge").GetString() ?? ""), Encoding.UTF8.GetBytes(challenge))) return Error("callback", "challenge_failed");
            }
            catch (OperationCanceledException) { return Error("timeout", "timeout"); }
            catch { return Error("callback", "challenge_failed"); }
            row["verifiedUntil"] = DateTime.UtcNow.AddMinutes(5);
        }
        if (!await Allowed(db, row)) return Error("denied", "access_denied");
        if (await Limited()) return Error("limit", "subscriptions");
        now = DateTime.UtcNow;
        row["generation"] = live && old!.Text("grantId") == grant.Id() ? old.Text("generation") : Guid.NewGuid().ToString();
        if (old?.GetValue("secret", BsonNull.Value) is Doc previous && old.Text("secretHash") != row.Text("secretHash"))
        {
            row["previousSecret"] = previous; row["previousSecretUntil"] = now.AddSeconds(120);
        }
        else if (old?.GetValue("previousSecretUntil", BsonNull.Value) is BsonDateTime until && until.ToUniversalTime() > now && old.Contains("previousSecret"))
        {
            row["previousSecret"] = old["previousSecret"]; row["previousSecretUntil"] = until;
        }
        var expires = now.AddMilliseconds(Math.Min(86400000, ttl.ToInt64()));
        row["expiresAt"] = expires; row["deleteAfter"] = expires.AddDays(7);
        try
        {
            if (old != null) { if ((await rows.ReplaceOneAsync(where, row)).MatchedCount == 0) return Error("conflict", "conflict"); }
            else await rows.InsertOneAsync(row);
        }
        catch (MongoWriteException e) when (e.WriteError.Category == ServerErrorCategory.DuplicateKey) { return Error("conflict", "conflict"); }
        return Results.Json(new { result = new { id = sid, refreshBefore = Stamp(expires), cursor = (string?)null, truncated = old.Flag("truncated") } });
    }
    internal static async Task Enqueue(IMongoDatabase db, Doc user, string key)
    {
        var uid = user.Text("userId"); var now = DateTime.UtcNow; var ts = Stamp(now); const string name = "operator.attention";
        var rows = db.Table("mcpEventSubscriptions");
        var subs = await rows.Find(new Doc { { "ownerUserId", uid }, { "name", name }, { "resourceId", "node" }, { "enabled", true }, { "expiresAt", new Doc("$gt", now) } }).Project<Doc>(new Doc { { "generation", 1 }, { "tokenId", 1 } }).ToListAsync();
        if (subs.Count == 0) return;
        if (await Full(db, uid, subs.Count))
        {
            await rows.UpdateManyAsync(new Doc("_id", new Doc("$in", new BsonArray(subs.Select(s => s["_id"])))), new Doc { { "$set", new Doc("truncated", true) }, { "$inc", new Doc("version", 1) } });
            return;
        }
        foreach (var sub in subs)
        {
            if (Mode(user, sub.Text("tokenId"), true) != "full") continue;
            var id = "evt_" + Hash(sub.Text("_id") + ":" + sub.Text("generation") + ":" + key);
            var payload = JsonSerializer.Serialize(new { eventId = id, name, timestamp = ts, data = new { resourceId = "node", kind = "release-available" }, cursor = (string?)null });
            var item = new Doc { { "subscriptionId", sub["_id"] }, { "ownerUserId", uid }, { "eventType", name }, { "resourceType", "operator" }, { "resourceExternalId", "node" }, { "protocol", "mcp-events" }, { "subscriptionGeneration", sub["generation"] }, { "payloadJson", payload }, { "status", "PENDING" }, { "attemptCount", 0 }, { "createdAtIso", ts }, { "nextAttemptAtIso", ts }, { "deleteAfter", now.AddDays(7) } };
            await db.Table("integrationWebhookDeliveries").UpdateOneAsync(new Doc("_id", id), new Doc("$setOnInsert", item), new UpdateOptions { IsUpsert = true });
        }
    }
    public static async Task<int> Deliver(IMongoDatabase db, bool demo, DateTime at)
    {
        var rows = db.Table("integrationWebhookDeliveries"); var due = Queue(); due["nextAttemptAtIso"] = new Doc("$lte", Stamp(at));
        var count = 0;
        foreach (var item in await rows.Find(due).Sort(new Doc("nextAttemptAtIso", 1)).Limit(4).ToListAsync())
        {
            var lease = new Doc { { "status", "SENDING" }, { "nextAttemptAtIso", Stamp(DateTime.UtcNow.AddMinutes(1)) } };
            var filter = due.DeepClone().AsBsonDocument; filter["_id"] = item["_id"]; filter["status"] = item["status"];
            if ((await rows.UpdateOneAsync(filter, new Doc("$set", lease))).MatchedCount == 0) continue;
            var code = 410;
            try
            {
                var now = DateTime.UtcNow;
                var sub = await db.Table("mcpEventSubscriptions").Find(new Doc { { "_id", item["subscriptionId"] }, { "ownerUserId", item["ownerUserId"] }, { "generation", item["subscriptionGeneration"] }, { "resourceId", "node" }, { "name", "operator.attention" }, { "enabled", true }, { "expiresAt", new Doc("$gt", now) } }).FirstOrDefaultAsync();
                if (sub != null && item.Text("eventType") == sub.Text("name") && item.Text("resourceExternalId") == "node" && await Allowed(db, sub))
                {
                    var purpose = "mcp-events/" + sub.Id();
                    var keys = new List<string> { Credentials.Unseal(purpose, sub.Object("secret")) };
                    if (sub.Contains("previousSecret") && sub.GetValue("previousSecretUntil", BsonNull.Value) is BsonDateTime until && until.ToUniversalTime() > now) keys.Add(Credentials.Unseal(purpose, sub.Object("previousSecret")));
                    (code, _) = await Callback.Send(sub.Text("callbackUrl"), sub.Id(), item.Id(), keys, item.Text("payloadJson"));
                }
            }
            catch { code = 0; }
            var fields = new Doc { { "status", "SENT" }, { "sentAtIso", Iso() }, { "lastError", "" } };
            if (code is < 200 or >= 300)
            {
                var final = code is >= 400 and < 500 and not 429;
                var n = item.CountOf("attemptCount") + (final ? 0 : 1);
                fields = new Doc { { "status", final || n >= 3 ? "FAILED" : "RETRY" }, { "attemptCount", n }, { "lastError", code == 0 ? "IOException" : "http_" + code } };
                if (fields.Text("status") == "RETRY") fields["nextAttemptAtIso"] = Stamp(DateTime.UtcNow.AddSeconds(n == 1 ? 5 : 30));
            }
            lease["_id"] = item["_id"];
            await rows.UpdateOneAsync(lease, new Doc("$set", fields));
            count++;
        }
        return count;
    }
}
