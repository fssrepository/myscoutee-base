global using Microsoft.AspNetCore.Builder;
global using Microsoft.AspNetCore.Http;
global using Microsoft.AspNetCore.Routing;
global using MongoDB.Bson;
global using MongoDB.Driver;
global using Doc = MongoDB.Bson.BsonDocument;
global using View = System.Collections.Generic.Dictionary<string, object?>;
global using static MyScoutee.Bootstrap;
using System.Security.Cryptography;
using System.Text;
using StackExchange.Redis;
using Microsoft.Extensions.DependencyInjection;
using Microsoft.Extensions.Hosting;

namespace MyScoutee;

public static class Bootstrap
{
    public static string Env(string key, string fallback = "") =>
        Environment.GetEnvironmentVariable(key) is { Length: > 0 } value ? value : fallback;
    public static bool Production => Env("SPRING_PROFILES_ACTIVE") == "prod";

    static IMongoDatabase Connect(string name, string uri)
    {
        if (uri == "")
        {
            var user = Uri.EscapeDataString(Env("MONGODB_USERNAME", Env("MONGO_APP_USERNAME", "guest")));
            var pass = Uri.EscapeDataString(Env("MONGODB_PASSWORD", Env("MONGO_APP_PASSWORD", "guest")));
            var host = Env("MONGODB_HOST", Production ? "mongodb" : "localhost");
            uri = $"mongodb://{user}:{pass}@{host}:{Env("MONGODB_PORT", "27017")}/{name}";
            if (Env("MONGODB_REPLICA_SET") is { Length: > 0 } set) uri += "?replicaSet=" + Uri.EscapeDataString(set);
        }
        var config = MongoClientSettings.FromConnectionString(uri);
        config.MaxConnectionPoolSize = 32;
        config.ServerSelectionTimeout = TimeSpan.FromSeconds(5);
        return new MongoClient(config).GetDatabase(name);
    }

    public sealed class Store
    {
        public IMongoDatabase Real { get; }
        public IMongoDatabase Demo { get; }
        public IConnectionMultiplexer Redis { get; }
        public Store()
        {
            var name = Env("MONGODB_DATABASE", Production ? "production_db" : "demo_db");
            var uri = Env("SPRING_MONGODB_URI");
            var demo = Env("MONGODB_DEMO_DATABASE", name);
            var demoUri = Env("MONGODB_DEMO_URI");
            Real = Connect(name, uri);
            Demo = name == demo && uri == demoUri ? Real : Connect(demo, demoUri);
            Redis = ConnectionMultiplexer.Connect(Env("SPRING_DATA_REDIS_HOST", Production ? "redis" : "localhost") + ":" + Env("SPRING_DATA_REDIS_PORT", "6379") + ",abortConnect=false");
        }
    }

    public static Store Databases(this HttpContext ctx) => ctx.RequestServices.GetRequiredService<Store>();
    public static string Param(this HttpContext ctx, string name) => ctx.Request.Query[name].ToString().Trim();
    public static string Header(this HttpContext ctx, string name) => ctx.Request.Headers[name].ToString().Trim();
    public static bool IsDemo(this HttpContext ctx) => ctx.Header("X-App-Session-Kind").Equals("demo", StringComparison.OrdinalIgnoreCase) || ctx.Param("sessionKind").Equals("demo", StringComparison.OrdinalIgnoreCase);
    public static IMongoDatabase Db(this HttpContext ctx) => ctx.Items[typeof(Clients)] as IMongoDatabase ?? (ctx.IsDemo() ? ctx.Databases().Demo : ctx.Databases().Real);
    public static IMongoCollection<Doc> Table(this IMongoDatabase db, string name) => db.GetCollection<Doc>(name);
    public static int Number(this HttpContext ctx, string key, int fallback) => ctx.Param(key) is { Length: > 0 } raw ? int.TryParse(raw, out var n) ? n : throw Reject(400) : fallback;
    public static BadHttpRequestException Reject(int status) => new("Request rejected", status);
    public static string Text(this Doc? d, string key) => d?.GetValue(key, BsonNull.Value) is BsonString s ? s.Value.Trim() : "";
    public static bool Flag(this Doc? d, string key) => d?.GetValue(key, false) == BsonBoolean.True;
    public static int CountOf(this Doc? d, string key) => d?.GetValue(key, 0) is { IsNumeric: true } n ? Math.Max(0, n.ToInt32()) : 0;
    public static Doc Object(this Doc? d, string key) => d?.GetValue(key, BsonNull.Value) as Doc ?? new();
    public static BsonArray List(this Doc? d, string key) => d?.GetValue(key, BsonNull.Value) as BsonArray ?? new();
    public static object? Value(this Doc? d, string key) => BsonTypeMapper.MapToDotNetValue(d?.GetValue(key, BsonNull.Value) ?? BsonNull.Value);
    public static string Id(this Doc d) => d["_id"].ToString()!;
    public static View Strings(this Doc? d, string names) => names.Split(' ').ToDictionary(k => k, k => (object?)d.Text(k));
    public static string NameUuid(string value)
    {
        var bytes = MD5.HashData(Encoding.UTF8.GetBytes(value));
        bytes[6] = (byte)(bytes[6] & 15 | 48);
        bytes[8] = (byte)(bytes[8] & 63 | 128);
        return new Guid(bytes, bigEndian: true).ToString();
    }

    public static string Iso() => DateTime.UtcNow.ToString("yyyy-MM-dd'T'HH:mm:ss.fff'Z'");
    public static Task<Doc> Body(this HttpContext ctx) => ctx.Body(allowNull: false);
    internal static async Task<Doc> Body(this HttpContext ctx, bool allowNull)
    {
        try
        {
            using var json = await System.Text.Json.JsonDocument.ParseAsync(ctx.Request.Body, cancellationToken: ctx.RequestAborted);
            if (allowNull && json.RootElement.ValueKind == System.Text.Json.JsonValueKind.Null) return new Doc();
            if (json.RootElement.ValueKind != System.Text.Json.JsonValueKind.Object) throw Reject(400);
            return (Doc)ReadValue(json.RootElement);
        }
        catch (System.Text.Json.JsonException) { throw Reject(400); }
    }

    // Read ordinary JSON only. Dollar-prefixed input must not be interpreted as BSON extended JSON.
    public static BsonValue ReadValue(System.Text.Json.JsonElement json)
    {
        switch (json.ValueKind)
        {
            case System.Text.Json.JsonValueKind.Object:
                var doc = new Doc();
                foreach (var field in json.EnumerateObject()) doc[field.Name] = ReadValue(field.Value);
                return doc;
            case System.Text.Json.JsonValueKind.Array: return new BsonArray(json.EnumerateArray().Select(ReadValue));
            case System.Text.Json.JsonValueKind.String: return new BsonString(json.GetString()!);
            case System.Text.Json.JsonValueKind.Number:
                if (json.TryGetInt32(out var i)) return i;
                if (json.TryGetInt64(out var n)) return n;
                if (json.TryGetDouble(out var value) && double.IsFinite(value)) return value;
                throw Reject(400);
            case System.Text.Json.JsonValueKind.True: return true;
            case System.Text.Json.JsonValueKind.False: return false;
            default: return BsonNull.Value;
        }
    }
    public static void Register(WebApplicationBuilder builder)
    {
        builder.Services.AddSingleton<Store>();
        if (Env("MYSCOUTEE_RUNTIME_STATUS_ENABLED").Equals("true", StringComparison.OrdinalIgnoreCase)) builder.Services.AddHostedService<RuntimeStatus>();
        builder.Services.AddSingleton<ChatRooms>();
        builder.Services.AddHostedService(service => service.GetRequiredService<ChatRooms>());
        builder.Services.AddSingleton<Catalog>();
        builder.Services.AddHostedService(service => service.GetRequiredService<Catalog>());
    }

    public static void UseServer(this WebApplication app)
    {
        app.UseWebSockets();
        app.Use(async (ctx, next) =>
        {
            MobileBuild.Advertise(ctx);
            var h = ctx.Response.Headers;
            h.XContentTypeOptions = "nosniff";
            h.XFrameOptions = "DENY";
            h["Referrer-Policy"] = "strict-origin-when-cross-origin";
            h["Permissions-Policy"] = "geolocation=(), microphone=(), camera=()";
            h.CacheControl = "no-cache, no-store, max-age=0, must-revalidate";
            try { await next(ctx); }
            catch (BadHttpRequestException ex) when (!ctx.Response.HasStarted) { ctx.Response.StatusCode = ex.StatusCode; }
        });
        app.MapGet("/health", async (Store store, CancellationToken cancel) =>
        {
            return await RuntimeStatus.Healthy(store, cancel) ? Results.Json(new { status = "UP" }) : Results.Json(new { status = "DOWN" }, statusCode: 503);
        });
    }
}
