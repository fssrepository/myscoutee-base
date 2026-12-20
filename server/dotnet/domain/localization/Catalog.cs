using Microsoft.Extensions.Hosting;
using Microsoft.Extensions.DependencyInjection;
using System.Collections.Concurrent;

namespace MyScoutee;

public sealed class Catalog(Store store) : BackgroundService
{
    public record Bundle(string Lang, string Version, Dictionary<string, string>? Data);
    private readonly ConcurrentDictionary<(IMongoDatabase, string), Lazy<Task<Bundle>>> entries = new();
    private readonly ConcurrentDictionary<IMongoDatabase, Lazy<Task<Doc>>> settings = new();

    protected override Task ExecuteAsync(CancellationToken cancel) =>
        Env("MONGODB_REPLICA_SET") == "" ? Task.CompletedTask : Task.WhenAll(new[] { store.Real, store.Demo }.Distinct().Select(db => Watch(db, cancel)));

    async Task Watch(IMongoDatabase db, CancellationToken cancel)
    {
        var filter = new Doc("ns.coll", new Doc("$in", new BsonArray { "i18n_bundles", "i18n_messages", "appSettings" }));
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

    public async Task<Bundle> Load(IMongoDatabase db, string lang)
    {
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
        app.MapGet("/i18n/bundle", async (HttpContext ctx, Catalog cache) =>
        {
            var bundle = await cache.Load(ctx.Db(), Documents.Language(ctx));
            ctx.Response.Headers.CacheControl = "no-store";
            return Results.Json(bundle.Version == ctx.Param("version") ? bundle with { Data = null } : bundle);
        });
    }
}
