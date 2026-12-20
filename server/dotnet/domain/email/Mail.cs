using System.Net;
using System.Text.Json;
using System.Text.RegularExpressions;
using Microsoft.AspNetCore.WebUtilities;
using Microsoft.Extensions.DependencyInjection;
namespace MyScoutee;

public static class Mail
{
    static async Task<IResult> Settings(HttpContext ctx)
    {
        if (!(await Session.Identify(ctx)).Flag("operator")) throw Reject(403);
        var rows = ctx.Db().Table("operatorEmailConfigurations");
        var current = await rows.Find(new Doc("_id", "global")).FirstOrDefaultAsync(ctx.RequestAborted) ?? new Doc();
        var revision = current.CountOf("revision");
        if (HttpMethods.IsPut(ctx.Request.Method))
        {
            var data = await ctx.Body();
            if (data.GetValue("expectedRevision", 0) != revision) throw Reject(409);
            var id = data.Text("providerId");
            var sender = data.Text("fromEmail");
            var name = data.Text("fromName");
            var key = data.Text("credential");
            if (id is not ("" or "sendgrid") || name.Length > 100 || sender.Length > 254 || sender.Length > 0 && !Regex.IsMatch(sender, @"^[^\s@]+@[^\s@][^\s@.]*\.[^\s@]+$") || key.Length > 4096 || key.Contains('\n') || key.Contains('\r')) throw Reject(400);
            BsonValue credential = data.Flag("clearCredential") || id != current.Text("providerId") ? BsonNull.Value : current.GetValue("credential", BsonNull.Value);
            if (key.Length > 0) credential = await EmailSecrets.Provider(ctx, key);
            var enabled = data.Flag("enabled");
            if (enabled && (id == "" || sender == "" || credential.IsBsonNull)) throw Reject(400);
            current = new Doc { { "enabled", enabled }, { "fromEmail", sender }, { "fromName", name }, { "providerId", id }, { "credential", credential }, { "updatedAtIso", Iso() } };
            try
            {
                var r = await rows.UpdateOneAsync(new Doc { { "_id", "global" }, { "revision", revision } }, new Doc { { "$set", current }, { "$inc", new Doc("revision", 1) } }, new UpdateOptions { IsUpsert = revision == 0 }, ctx.RequestAborted);
                if (r.MatchedCount == 0 && r.UpsertedId == null) throw Reject(409);
            }
            catch (MongoWriteException e) when (e.WriteError.Category == ServerErrorCategory.DuplicateKey) { throw Reject(409); }
            revision++;
        }
        var result = current.Strings("providerId fromEmail fromName");
        result["revision"] = revision;
        result["enabled"] = current.Flag("enabled");
        result["credentialConfigured"] = !current.GetValue("credential", BsonNull.Value).IsBsonNull;
        result["availableProviders"] = new[] { new { id = "sendgrid", label = "SendGrid", icon = "mail", palette = "blue" } };
        return Results.Json(result);
    }

    static readonly Lazy<string> Template = new(() => File.ReadAllText(Path.Combine(AppContext.BaseDirectory, "../../resources/email/unsubscribe.html")));
    static async Task<IResult> Page(HttpContext ctx)
    {
        var lang = Documents.Language(ctx);
        var nonce = Guid.NewGuid().ToString();
        var brand = (await ctx.Db().Table("deploymentConfigurations").Find(new Doc("_id", "deployment-configuration")).Project<Doc>(new Doc("branding", 1)).FirstAsync(ctx.RequestAborted)).Object("branding");
        var labels = (await ctx.RequestServices.GetRequiredService<Catalog>().Load(ctx.Db(), lang)).Data!;
        var origin = new Uri(Env("EMAIL_BASE_URL", Production ? "https://localhost" : "http://localhost").TrimEnd('/') + "/");
        var logo = new Uri(origin, brand.Text("logoUrl"));
        if (logo.Scheme is not ("http" or "https")) throw Reject(500);
        var values = new Dictionary<string, string> { { "lang", lang }, { "nonce", nonce }, { "logo", logo.AbsoluteUri }, { "product", brand.Text("productName") } };
        var html = Regex.Replace(Template.Value, @"{{(\w+)}}", match =>
        {
            var name = match.Groups[1].Value;
            return WebUtility.HtmlEncode(values.GetValueOrDefault(name) ?? labels.GetValueOrDefault("email.unsubscribe." + name) ?? "");
        });
        var headers = ctx.Response.Headers;
        headers.CacheControl = "no-store";
        headers["Referrer-Policy"] = "no-referrer";
        headers.ContentSecurityPolicy = $"default-src 'none'; img-src 'self' https: http:; style-src 'nonce-{nonce}'; script-src 'nonce-{nonce}'; connect-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'";
        return Results.Content(html, "text/html;charset=UTF-8");
    }

    static async Task<IResult> Unsubscribe(HttpContext ctx)
    {
        var token = (await ctx.Body()).Text("token");
        if (!Regex.IsMatch(token, "^[A-Za-z0-9_-]{20,2048}$")) throw Reject(400);
        string hash, mode;
        try
        {
            var input = JsonSerializer.Deserialize<Dictionary<string, string>>(WebEncoders.Base64UrlDecode(token)) ?? throw Reject(400);
            var envelope = new Doc();
            foreach (var pair in input) envelope[pair.Key] = pair.Value ?? "";
            var ticket = JsonSerializer.Deserialize<Dictionary<string, string>>(await EmailSecrets.Ticket(ctx, envelope)) ?? throw Reject(400);
            hash = ticket.GetValueOrDefault("recipientHash") ?? "";
            mode = ticket.GetValueOrDefault("mode") ?? "";
        }
        catch (Exception e) when (e is JsonException or FormatException or BadHttpRequestException) { throw Reject(400); }
        if (mode is not ("DEMO" or "REAL") || !Regex.IsMatch(hash, @"^[a-f0-9]{64}\z")) throw Reject(400);
        var rows = (mode == "DEMO" ? ctx.Databases().Demo : ctx.Databases().Real).Table("emailUnsubscriptions");
        var match = new Doc("_id", hash);
        var saved = false;
        if (!ctx.Request.Path.Value!.EndsWith("/status"))
        {
            try
            {
                await rows.UpdateOneAsync(match, new Doc("$setOnInsert", new Doc("unsubscribedAtIso", Iso())), new UpdateOptions { IsUpsert = true }, ctx.RequestAborted);
                saved = true;
            }
            catch (MongoWriteException e) when (e.WriteError.Category == ServerErrorCategory.DuplicateKey) { }
        }
        ctx.Response.Headers.CacheControl = "no-store";
        return Results.Json(new { unsubscribed = saved || await rows.Find(match).AnyAsync(ctx.RequestAborted) });
    }
    public static void MapMail(this WebApplication app)
    {
        app.MapMethods("/operator/email-configuration", ["GET", "PUT"], (Func<HttpContext, Task<IResult>>)Settings);
        foreach (var path in new[] { "/public/email/unsubscribe", "/api/public/email/unsubscribe" })
        {
            app.MapGet(path, (Func<HttpContext, Task<IResult>>)Page);
            app.MapPost(path, (Func<HttpContext, Task<IResult>>)Unsubscribe);
            app.MapPost(path + "/status", (Func<HttpContext, Task<IResult>>)Unsubscribe);
        }
    }
}
