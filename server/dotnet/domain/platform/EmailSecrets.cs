using System.Net.Http.Json;
using System.Security.Cryptography;
using System.Text;
using System.Text.Json;
namespace MyScoutee;

public static class EmailSecrets
{
    const string Root = "/_internal/v1/platform/email-secrets/";
    const string Prefix = "MYSCOUTEE_REMOTE_EMAIL_SECRETS_";
    static readonly string Token = Env(Prefix + "COMMAND_TOKEN");
    static readonly HttpClient Client = new(new HttpClientHandler { AllowAutoRedirect = false, UseProxy = false }) { Timeout = TimeSpan.FromSeconds(5), MaxResponseContentBufferSize = 1 << 20 };

    static BsonValue Apply(string operation, Doc data)
    {
        var purpose = data.Text("purpose") switch { "PROVIDER" => "operator-email-provider", "UNSUBSCRIBE" => "email-unsubscribe-v1", _ => throw Reject(400) };
        if (operation == "encrypt")
        {
            var text = data.GetValue("plaintext", BsonNull.Value) is BsonString s ? s.Value : "";
            if (string.IsNullOrWhiteSpace(text) || text.Length > 65536) throw Reject(400);
            return Credentials.Seal(purpose, text);
        }
        if (data.GetValue("envelope", BsonNull.Value) is not Doc e) throw Reject(400);
        return Credentials.Unseal(purpose, e);
    }
    public static void MapEmailSecrets(this WebApplication app)
    {
        if (Env("MYSCOUTEE_ASSEMBLY") != "identity") return;
        foreach (var operation in new[] { "encrypt", "decrypt" }) app.MapPost(Root + operation, async (HttpContext ctx) =>
        {
            if (Token.Length == 0 || !CryptographicOperations.FixedTimeEquals(Encoding.UTF8.GetBytes("Bearer " + Token), Encoding.UTF8.GetBytes(ctx.Header("Authorization")))) throw Reject(401);
            if (ctx.Header("X-MyScoutee-Session-Mode") is not ("REAL" or "DEMO")) throw Reject(400);
            if (ctx.Request.ContentLength > 1 << 20) throw Reject(413);
            ctx.Response.Headers.CacheControl = "no-store";
            var value = Apply(operation, await ctx.Body());
            return Results.Json(new { resolved = true, value = BsonTypeMapper.MapToDotNetValue(value) });
        });
    }
    static async Task<BsonValue> Process(HttpContext ctx, string operation, Doc data)
    {
        if (Env("MYSCOUTEE_ASSEMBLY", "monolith") == "monolith") return Apply(operation, data);
        if (Token.Length == 0 || !Uri.TryCreate(Env(Prefix + "URL"), UriKind.Absolute, out var url) || url.PathAndQuery != "/" || url.UserInfo != "" || url.Fragment != "" || !(url.Scheme == "https" || url.Scheme == "http" && Env(Prefix + "ALLOW_INSECURE_HTTP") == "true")) throw Reject(503);
        using var request = new HttpRequestMessage(HttpMethod.Post, new Uri(url, Root + operation)) { Content = JsonContent.Create(BsonTypeMapper.MapToDotNetValue(data)) };
        request.Headers.Authorization = new System.Net.Http.Headers.AuthenticationHeaderValue("Bearer", Token);
        request.Headers.Add("X-MyScoutee-Session-Mode", ctx.IsDemo() ? "DEMO" : "REAL");
        try
        {
            using var response = await Client.SendAsync(request, ctx.RequestAborted);
            response.EnsureSuccessStatusCode();
            using var json = JsonDocument.Parse(await response.Content.ReadAsByteArrayAsync(ctx.RequestAborted));
            if (ReadValue(json.RootElement) is Doc result && result.Flag("resolved") && result.TryGetValue("value", out var value)) return value;
        }
        catch (Exception e) when (e is JsonException or HttpRequestException or TaskCanceledException) { }
        throw Reject(503);
    }
    public static async Task<Doc> Provider(HttpContext ctx, string key) => await Process(ctx, "encrypt", new Doc { { "purpose", "PROVIDER" }, { "plaintext", key } }) as Doc ?? throw Reject(503);
    public static async Task<string> Ticket(HttpContext ctx, Doc envelope) => await Process(ctx, "decrypt", new Doc { { "purpose", "UNSUBSCRIBE" }, { "envelope", envelope } }) is BsonString s ? s.Value : throw Reject(503);
}
