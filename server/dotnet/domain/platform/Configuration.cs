using System.Text;
using System.Text.Json;
using System.Text.RegularExpressions;
using Microsoft.Extensions.DependencyInjection;
namespace MyScoutee;

public static class Deployment
{
    // Stable 1.x deployment schemas starting at 1.6.0.
    private const string DeploymentSchema = @"\A1\.(?:[6-9]|[1-9][0-9]+)\.(?:0|[1-9][0-9]*)\z";
    public static readonly string[] Kinds = ["authentication", "messaging"];
    public static View FirebaseView(Doc f)
    {
        var client = f.Object("publicClient").Strings("apiKey authDomain storageBucket messagingSenderId appId measurementId vapidKey");
        client["projectId"] = f.Text("projectId");
        var revision = Integer(f, "revision");
        client["revision"] = revision;
        var ready = "projectId apiKey authDomain messagingSenderId appId vapidKey".Split(' ').All(k => client[k] is string { Length: > 0 });
        View state = new() { { "projectId", client["projectId"] }, { "publicConfiguration", client }, { "active", f.Flag("active") }, { "activatedAt", f.Value("activatedAt") } };
        foreach (var k in Kinds)
        {
            var configured = f.Value(k + "CredentialEnvelope") != null;
            state[k + "CredentialConfigured"] = configured;
            state[k + "TestedAt"] = f.Value(k + "TestedAt");
            ready &= configured && f.Value(k + "TestedRevision") != null && Integer(f, k + "TestedRevision") == revision;
        }
        state["readyToActivate"] = ready;
        return state;
    }
    static long Integer(Doc row, string field) => row.GetValue(field, BsonNull.Value) switch
    {
        BsonInt32 i => i.Value,
        BsonInt64 i => i.Value,
        BsonNull => 0,
        _ => throw Reject(503)
    };

    static async Task<IResult> Read(HttpContext ctx)
    {
        var op = ctx.Request.Path.StartsWithSegments("/operator");
        var client = ctx.Request.Path.Value!.EndsWith("/firebase-config");
        if (op && !(await Session.Identify(ctx)).Flag("operator")) throw Reject(403);
        if (client)
        {
            ctx.Response.Headers.CacheControl = "no-store";
            ctx.Response.Headers.Pragma = "no-cache";
            if (ctx.IsDemo()) return Results.NoContent();
        }
        var db = ctx.Db();
        Doc? doc;
        try
        {
            doc = await db.Table("deploymentConfigurations").Find(new Doc("_id", "deployment-configuration"))
                .FirstOrDefaultAsync(ctx.RequestAborted);
        }
        catch (MongoException) { throw Reject(503); }
        if (doc == null || doc.Value("version") == null) throw Reject(503);
        if (doc.Value("schemaVersion") is not string schema || !Regex.IsMatch(schema, DeploymentSchema)) throw Reject(503);
        if (HttpMethods.IsPost(ctx.Request.Method) && await Firebase.Change(ctx, doc) is IResult response) return response;
        if (HttpMethods.IsPut(ctx.Request.Method)) await ConfigurationUpdate.Save(ctx, doc);
        var b = doc.Object("branding");
        var f = doc.Object("firebase");
        if (doc.GetValue("privacyContact", BsonNull.Value) is not Doc privacy ||
            doc.GetValue("socialLinks", BsonNull.Value) is not BsonArray links ||
            doc.Value("integration") == null || b.Value("logoUrl") == null || f.Value("projectId") == null ||
            b.Value("revision") == null || Integer(b, "revision") < 0 || Integer(f, "revision") < 0)
            throw Reject(503);
        var index = Integer(b, "logoCharacterIndex");
        if (index < -1 || index >= b.Text("productName").EnumerateRunes().Count()) throw Reject(503);
        var owner = privacy.Text("dataControllerName");
        var mail = privacy.Text("privacyContactEmail");
        if (!Equals(privacy.Value("dataControllerName") ?? "", owner) || !Equals(privacy.Value("privacyContactEmail") ?? "", mail) ||
            !ConfigurationUpdate.ValidPrivacyContact(owner, mail))
            throw Reject(503);
        var contact = privacy.Strings("dataControllerName privacyContactEmail");
        contact["configured"] = owner != "";
        var brand = b.Strings("productName homeLabel logoUrl");
        brand["logoCharacterIndex"] = index;
        brand["revision"] = Integer(b, "revision");
        try
        {
            brand["socialLinks"] = BsonTypeMapper.MapToDotNetValue(ConfigurationUpdate.SocialLinks(links, stored: true));
        }
        catch (BadHttpRequestException error) when (error.StatusCode == 400) { throw Reject(503); }
        var firebase = FirebaseView(f);
        if (b.Text("productName") == "" || b.Text("homeLabel") == "" || f.Flag("active") && firebase["readyToActivate"] is not true) throw Reject(503);
        if (client)
        {
            if (!f.Flag("active")) return Results.NoContent();
            foreach (var kind in Kinds) Credentials.Unseal("firebase-" + kind + "-credential", f.Object(kind + "CredentialEnvelope"));
            return Results.Json(firebase["publicConfiguration"]);
        }
        if (op)
        {
            var settings = await ctx.RequestServices.GetRequiredService<Catalog>().Settings(db);
            return Results.Json(new
            {
                capability = "AVAILABLE",
                unavailableReason = (string?)null,
                adminEmails = settings.Value("adminEmails") ?? Array.Empty<string>(),
                branding = brand,
                privacyContact = contact,
                socialLinks = brand["socialLinks"],
                integration = new { publicBaseUrl = doc.Object("integration").Value("publicBaseUrl") },
                firebase,
                updatedAt = doc.Value("updatedAt")
            });
        }
        brand["privacyContact"] = contact;
        brand["firebaseMessagingConfigured"] = firebase["messagingCredentialConfigured"];
        return PublicResponse(ctx, doc, brand);
    }

    static IResult PublicResponse(HttpContext ctx, Doc doc, View brand)
    {
        ctx.Response.Headers.CacheControl = "no-store";
        ctx.Response.Headers.Append("Vary", "User-Agent");
        if (doc.GetValue("interfaceModeSwitchEnabled", BsonNull.Value) is BsonBoolean enabled)
            brand["interfaceModeSwitchEnabled"] = enabled.Value;
        var raw = ctx.Header("X-MyScoutee-Landing");
        if (raw.Length == 0) return Results.Json(brand);
        try
        {
            using var json = JsonDocument.Parse(raw);
            var entry = json.RootElement;
            if (entry.ValueKind == JsonValueKind.Object &&
                entry.TryGetProperty("defaultWorkspaceType", out var selected) && selected.ValueKind == JsonValueKind.String &&
                entry.TryGetProperty("availableWorkspaceTypes", out var available) && available.ValueKind == JsonValueKind.Array &&
                available.EnumerateArray().All(item => item.ValueKind == JsonValueKind.String))
            {
                var types = available.EnumerateArray().Select(item => item.GetString()).ToArray();
                if (types.Contains(selected.GetString()))
                {
                    brand["defaultWorkspaceType"] = selected.GetString();
                    brand["availableWorkspaceTypes"] = types;
                }
            }
        }
        catch (JsonException)
        {
            // Invalid presentation hints do not invalidate the persisted configuration.
        }
        return Results.Json(brand);
    }
    public static void MapConfiguration(this WebApplication app)
    {
        app.MapPost("/operator/configuration/tests", (Func<HttpContext, Task<IResult>>)Read);
        app.MapPost("/operator/configuration/firebase/activate", (Func<HttpContext, Task<IResult>>)Read);
        app.MapPut("/operator/configuration", (Func<HttpContext, Task<IResult>>)Read);
        foreach (var path in new[] { "/deployment/configuration", "/deployment/configuration/firebase-config", "/operator/configuration" })
            app.MapGet(path, (Func<HttpContext, Task<IResult>>)Read);
    }
}
