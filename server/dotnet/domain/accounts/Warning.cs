using System.Net;
using System.Net.Http.Json;
using System.Security.Cryptography;
using System.Text;
using System.Text.Json;
using System.Text.RegularExpressions;
using Microsoft.AspNetCore.WebUtilities;
using static MyScoutee.Jobs;
namespace MyScoutee;

public static class Warning
{
    static readonly HttpClient Sender = new(new HttpClientHandler { AllowAutoRedirect = false }) { Timeout = TimeSpan.FromSeconds(10) };
    static readonly string[] Layout = new[] { "txt", "html" }.Select(ext => File.ReadAllText(Path.Combine(AppContext.BaseDirectory, "../../resources/email/delivery." + ext))).ToArray();
    static async Task<(string, string?, int)> Send(IMongoDatabase db, bool demo, Doc cfg, Doc brand, Dictionary<string, string> labels, Doc user, string id, DateTime purgeAt)
    {
        var email = user.Text("email"); var name = user.Text("name"); if (email == "") return ("failed", null, 0);
        var hash = Convert.ToHexStringLower(SHA256.HashData(Encoding.UTF8.GetBytes(email.ToLowerInvariant())));
        if (await db.Table("emailUnsubscriptions").Find(new Doc("_id", hash)).AnyAsync()) return ("unsubscribed", null, 0);
        var origin = Env("EMAIL_BASE_URL", Production ? "https://localhost" : "http://localhost").TrimEnd('/');
        var logo = new Uri(new Uri(origin + "/"), brand.Text("logoUrl"));
        if (logo.Scheme is not ("http" or "https") || new Uri(origin).Scheme is not ("http" or "https")) return ("failed", null, 0);
        var ticket = Credentials.Seal("email-unsubscribe-v1", JsonSerializer.Serialize(new { recipientHash = hash, mode = demo ? "DEMO" : "REAL" }));
        var token = WebEncoders.Base64UrlEncode(JsonSerializer.SerializeToUtf8Bytes(ticket.ToDictionary(e => e.Name, e => e.Value.AsString)));
        var address = cfg.Text("fromEmail"); var sender = cfg.Text("fromName") == "" ? brand.Text("productName") : cfg.Text("fromName");
        var subject = labels["account.deletion.warning.subject"];
        var body = labels["account.deletion.warning.body"].Replace("{{purgeAt}}", Stamp(purgeAt)).Replace("{{name}}", name);
        var values = new Dictionary<string, string> { { "logo", logo.AbsoluteUri }, { "product", brand.Text("productName") }, { "subject", subject }, { "body", body }, { "sender", labels["email.sender"] }, { "address", sender + " <" + address + ">" }, { "link", origin + "/api/public/email/unsubscribe#token=" + token }, { "action", labels["email.unsubscribe.action"] } };
        var content = new[] { "text/plain", "text/html" }.Select((type, i) => new { type, value = Regex.Replace(Layout[i], @"{{(\w+)}}", m => i == 0 ? values[m.Groups[1].Value] : WebUtility.HtmlEncode(values[m.Groups[1].Value])) }).ToArray();
        var data = new { @from = new { email = address, name = sender }, reply_to = new { email = address }, subject, personalizations = new[] { new { to = new[] { new { email, name } }, custom_args = new { deletionEpisode = id } } }, content };
        var key = Credentials.Unseal("operator-email-provider", cfg.Object("credential"));
        try
        {
            using var request = new HttpRequestMessage(HttpMethod.Post, Env("EMAIL_SENDGRID_ENDPOINT", "https://api.sendgrid.com/v3/mail/send")) { Content = JsonContent.Create(data) };
            request.Headers.Authorization = new("Bearer", key);
            using var response = await Sender.SendAsync(request);
            if (response.IsSuccessStatusCode) return ("sent", response.Headers.TryGetValues("X-Message-Id", out var ids) ? ids.FirstOrDefault() : "", 0);
            if ((int)response.StatusCode is 429 or >= 500) return ("retry", null, (int)(response.Headers.RetryAfter?.Delta?.TotalSeconds ?? 0));
            return ("failed", null, 0);
        }
        catch (HttpRequestException e) when (e.HttpRequestError == HttpRequestError.NameResolutionError || e.InnerException is System.Net.Sockets.SocketException { SocketErrorCode: System.Net.Sockets.SocketError.ConnectionRefused }) { return ("retry", null, 0); }
        catch (HttpRequestException) { return ("unknown", null, 0); }
        catch (TaskCanceledException) { return ("unknown", null, 0); }
    }
    public static async Task<int> Run(IMongoDatabase db, bool demo, DateTime at, Catalog catalog)
    {
        var days = Purge.Days; if (days < 5) return 0;
        var cfg = await db.Table("operatorEmailConfigurations").Find(new Doc { { "_id", "global" }, { "enabled", true }, { "providerId", "sendgrid" } }).FirstOrDefaultAsync();
        if (cfg == null || cfg.Object("credential").ElementCount == 0) return 0;
        var rows = db.Table("accountDeletionWarnings"); var users = db.Table("users"); var ts = Stamp(at);
        await rows.UpdateManyAsync(new Doc { { "baseGroupId", BsonNull.Value }, { "status", "sending" }, { "startedAtIso", new Doc("$lt", Stamp(at.AddSeconds(-120))) } }, new Doc("$set", new Doc("status", "unknown")));
        var due = new Doc { { "baseGroupId", BsonNull.Value }, { "status", "retry" }, { "nextAttemptAtIso", new Doc("$lte", ts) }, { "attemptCount", new Doc("$lt", 4) } };
        var window = new Doc { { "$gt", Stamp(at.AddDays(-days)) }, { "$lte", Stamp(at.AddDays(5 - days)) } };
        var query = new Doc { { "profileStatus", "deleted" }, { "deletedAtIso", window }, { "$expr", new Doc("$ne", new BsonArray { "$deletedAtIso", new Doc("$ifNull", new BsonArray { "$deletionWarningFor", "" }) }) } };
        var sent = 0; Dictionary<string, string>? labels = null; Doc? brand = null;
        async Task Deliver(Doc c)
        {
            var uid = c.Text("userId"); var episode = c.Text("deletedAtIso"); var n = c.CountOf("attemptCount");
            var match = new Doc { { "userId", uid }, { "deletedAtIso", episode } };
            var purgeAt = DateTimeOffset.Parse(episode).UtcDateTime.AddDays(days);
            var u = await users.Find(new Doc { { "userId", uid }, { "deletedAtIso", episode }, { "profileStatus", "deleted" } }).Project<Doc>(new Doc { { "email", 1 }, { "name", 1 } }).FirstOrDefaultAsync();
            string status = "cancelled"; string? external = null; int delay = 0;
            if (u != null && purgeAt > at)
            {
                labels ??= (await catalog.Load(db, "en")).Data!;
                brand ??= (await db.Table("deploymentConfigurations").Find(new Doc("_id", "deployment-configuration")).Project<Doc>(new Doc("branding", 1)).FirstAsync()).Object("branding");
                (status, external, delay) = await Send(db, demo, cfg, brand, labels, u, c.Text("_id"), purgeAt);
            }
            var end = DateTime.UtcNow;
            if (status == "retry" && n >= 4) status = "failed";
            var fields = new Doc { { "status", status }, { "providerMessageId", external == null ? BsonNull.Value : new BsonString(external) }, { "finishedAtIso", Stamp(end) } };
            if (status == "retry")
            {
                var backoff = Math.Max(1, int.TryParse(Env("EMAIL_ACCOUNT_WARNING_INITIAL_RETRY_DELAY_SECONDS"), out var sec) ? sec : 60) << (n - 1);
                fields["nextAttemptAtIso"] = Stamp(end.AddSeconds(Math.Min((purgeAt - end).TotalSeconds, Math.Max(backoff, delay))));
            }
            await rows.UpdateOneAsync(new Doc { { "_id", c["_id"] }, { "status", "sending" }, { "attemptCount", n } }, new Doc("$set", fields));
            await users.UpdateOneAsync(match, new Doc("$set", new Doc("deletionWarningFor", episode)));
            if (status == "sent") sent++;
        }
        foreach (var r in await rows.Find(due).Sort(new Doc { { "nextAttemptAtIso", 1 }, { "_id", 1 } }).Limit(100).ToListAsync())
        {
            var filter = due.DeepClone().AsBsonDocument; filter["_id"] = r["_id"]; filter["attemptCount"] = r["attemptCount"];
            var claim = await rows.FindOneAndUpdateAsync(filter, new Doc { { "$set", new Doc { { "status", "sending" }, { "startedAtIso", ts } } }, { "$inc", new Doc("attemptCount", 1) }, { "$unset", new Doc("nextAttemptAtIso", "") } }, new FindOneAndUpdateOptions<Doc> { ReturnDocument = ReturnDocument.After });
            if (claim != null) await Deliver(claim);
        }
        foreach (var u in await users.Find(query).Project<Doc>(new Doc { { "userId", 1 }, { "deletedAtIso", 1 } }).Sort(new Doc { { "deletedAtIso", 1 }, { "userId", 1 } }).Limit(100).ToListAsync())
        {
            var uid = u.Text("userId"); var episode = u.Text("deletedAtIso"); var id = uid + ":" + episode;
            var claim = new Doc { { "_id", id }, { "baseGroupId", BsonNull.Value }, { "userId", uid }, { "deletedAtIso", episode }, { "status", "sending" }, { "startedAtIso", ts }, { "attemptCount", 1 } };
            var prior = await rows.FindOneAndUpdateAsync(new Doc("_id", id), new Doc("$setOnInsert", claim), new FindOneAndUpdateOptions<Doc> { IsUpsert = true });
            if (prior == null) await Deliver(claim);
            else if (prior.Text("status") != "sending") await users.UpdateOneAsync(new Doc { { "userId", uid }, { "deletedAtIso", episode } }, new Doc("$set", new Doc("deletionWarningFor", episode)));
        }
        return sent;
    }
}
