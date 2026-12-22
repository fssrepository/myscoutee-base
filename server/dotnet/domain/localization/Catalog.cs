using System.Net.Http.Json;
using System.Security.Cryptography;
using System.Text;
using System.Text.RegularExpressions;
using Microsoft.Extensions.Hosting;
using Microsoft.Extensions.DependencyInjection;
using System.Collections.Concurrent;

namespace MyScoutee;

public sealed class Catalog(Store store) : BackgroundService
{
    const string Path = "/_internal/v1/localization/bundle";
    const string Prefix = "MYSCOUTEE_REMOTE_LOCALIZATION_";
    static readonly bool Consumer = Env("MYSCOUTEE_ASSEMBLY", "monolith") is not ("monolith" or "communication");
    static readonly HttpClient Client = new(new HttpClientHandler { AllowAutoRedirect = false, UseProxy = false })
        { Timeout = TimeSpan.FromSeconds(10), MaxResponseContentBufferSize = 2 << 20 };
    static string Credential()
    {
        var token = Env(Prefix + "READ_TOKEN");
        if (!Regex.IsMatch(token, "^[a-zA-Z0-9_-]{43,128}$")) throw Reject(503);
        return "Bearer " + token;
    }

    public record Bundle(string Lang, string Version, Dictionary<string, string>? Data);
    private readonly ConcurrentDictionary<(IMongoDatabase, string), Lazy<Task<Bundle>>> entries = new();
    private readonly ConcurrentDictionary<IMongoDatabase, Lazy<Task<Doc>>> settings = new();

    protected override Task ExecuteAsync(CancellationToken cancel) =>
        Env("MONGODB_REPLICA_SET") == "" ? Task.CompletedTask : Task.WhenAll(new[] { store.Real, store.Demo }.Distinct().Select(db => Watch(db, cancel)));

    async Task Watch(IMongoDatabase db, CancellationToken cancel)
    {
        var filter = new Doc("ns.coll", new Doc("$in", Consumer ? new BsonArray { "appSettings" } : new BsonArray { "i18n_bundles", "i18n_messages", "appSettings" }));
        var pipeline = new EmptyPipelineDefinition<ChangeStreamDocument<Doc>>().Match(filter);
        while (!cancel.IsCancellationRequested)
        {
            try
            {
                using var changes = await db.WatchAsync(pipeline, cancellationToken: cancel);
                entries.Clear();
                settings.Clear();
                while (await changes.MoveNextAsync(cancel))
                {
                    if (!changes.Current.Any()) continue;
                    entries.Clear();
                    settings.Clear();
                }
            }
            catch (Exception) when (!cancel.IsCancellationRequested)
            {
                entries.Clear();
                settings.Clear();
                await Task.Delay(5000, cancel);
            }
        }
    }

    public void SetSettings(IMongoDatabase db, Doc snapshot) => settings[db] = new(() => Task.FromResult(snapshot));
    public async Task<Doc> Settings(IMongoDatabase db)
    {
        try { return await settings.GetOrAdd(db, d => new(async () => await d.Table("appSettings").Find(new Doc()).FirstOrDefaultAsync() ?? new Doc())).Value; }
        catch { settings.TryRemove(db, out _); throw; }
    }

    async Task<Bundle> Remote(IMongoDatabase db, string lang)
    {
        if (!Uri.TryCreate(Env(Prefix + "URL"), UriKind.Absolute, out var url) || url.PathAndQuery != "/" || url.UserInfo != "" ||
            url.Fragment != "" || !(url.Scheme == "https" || url.Scheme == "http" && Env(Prefix + "ALLOW_INSECURE_HTTP") == "true")) throw Reject(503);
        var previous = entries.TryGetValue((db, lang), out var cached) ? await cached.Value : null;
        var path = Path + "?lang=" + Uri.EscapeDataString(lang) + "&version=" + Uri.EscapeDataString(previous?.Version ?? "");
        using var request = new HttpRequestMessage(HttpMethod.Get, new Uri(url, path));
        request.Headers.Add("Authorization", Credential());
        request.Headers.Add("X-MyScoutee-Session-Mode", db == store.Real ? "REAL" : "DEMO");
        using var response = await Client.SendAsync(request);
        response.EnsureSuccessStatusCode();
        var result = await response.Content.ReadFromJsonAsync<Bundle>();
        if (result?.Lang != lang || result.Version == null) throw Reject(503);
        if (result.Data == null) return previous?.Version == result.Version ? previous : throw Reject(503);
        entries[(db, lang)] = new(() => Task.FromResult(result));
        return result;
    }

    public async Task<Bundle> Load(IMongoDatabase db, string lang)
    {
        if (Consumer) return await Remote(db, lang);
        try
        {
            return await entries.GetOrAdd((db, lang), k => new(async () =>
            {
                var query = new Doc("lang", lang);
                var meta = await db.Table("i18n_bundles").Find(query).FirstOrDefaultAsync();
                var rows = await db.Table("i18n_messages").Find(query).Project<Doc>(new Doc { { "_id", 0 }, { "key", 1 }, { "value", 1 } }).ToListAsync();
                var data = new Dictionary<string, string>();
                foreach (var row in rows) data[row.Text("key")] = row["value"].AsString;
                return new Bundle(lang, meta.Text("version"), data);
            })).Value;
        }
        catch { entries.TryRemove((db, lang), out _); throw; }
    }
    public static async Task<string?> Message(HttpContext ctx, string key)
    {
        var catalog = ctx.RequestServices.GetRequiredService<Catalog>();
        var bundle = await catalog.Load(ctx.Db(), Documents.Language(ctx));
        return bundle.Data!.GetValueOrDefault(key) ?? (await catalog.Load(ctx.Db(), "en")).Data!.GetValueOrDefault(key);
    }
    public static void Map(WebApplication app)
    {
        if (Env("MYSCOUTEE_ASSEMBLY") == "communication") app.MapGet(Path, async (HttpContext ctx, Catalog cache, Store databases) =>
        {
            if (!CryptographicOperations.FixedTimeEquals(Encoding.UTF8.GetBytes(Credential()), Encoding.UTF8.GetBytes(ctx.Header("Authorization")))) throw Reject(401);
            var db = ctx.Header("X-MyScoutee-Session-Mode") switch { "REAL" => databases.Real, "DEMO" => databases.Demo, _ => throw Reject(400) };
            var bundle = await cache.Load(db, Documents.Language(ctx, ctx.Param("acceptLanguage")));
            ctx.Response.Headers.CacheControl = "no-store";
            return Results.Json(bundle.Version.Length > 0 && bundle.Version == ctx.Param("version") ? bundle with { Data = null } : bundle);
        });
        app.MapGet("/i18n/bundle", async (HttpContext ctx, Catalog cache) =>
        {
            var bundle = await cache.Load(ctx.Db(), Documents.Language(ctx));
            ctx.Response.Headers.CacheControl = "no-store";
            return Results.Json(bundle.Version == ctx.Param("version") ? bundle with { Data = null } : bundle);
        });
    }
}
