using System.Text.Json;
using System.Text.RegularExpressions;
namespace MyScoutee;

public static class Tls
{
    const string Base = "/operator/configuration/tls";
    static readonly string Root = Env("OPERATOR_TLS_STATE_DIR", "/var/lib/myscoutee-template/tls");
    static Doc? Read(string name)
    {
        var file = new FileInfo(Path.Combine(Root, name));
        if (!file.Exists || file.LinkTarget != null) return null;
        if (file.Length > 262144) throw Reject(503);
        return Doc.Parse(File.ReadAllText(file.FullName));
    }
    static string? Optional(Doc? data, string key) => data.Text(key) is { Length: > 0 } value ? value : null;
    static View Configuration(Doc? data, bool enabled)
    {
        return new View
        {
            ["capability"] = enabled ? "AVAILABLE" : "BACKEND_UNAVAILABLE",
            ["unavailableReason"] = enabled ? null : "operator.configuration.tls.backend.unavailable",
            ["enabled"] = data.Flag("enabled"),
            ["mode"] = Optional(data, "mode") ?? "AUTOMATIC",
            ["autoRenew"] = data == null ? enabled : data.Flag("autoRenew"),
            ["domain"] = data.Text("domain").ToLowerInvariant(),
            ["contactEmail"] = data.Text("contactEmail").ToLowerInvariant(),
            ["certificateConfigured"] = data.Flag("certificateConfigured"),
            ["certificateIssuer"] = Optional(data, "certificateIssuer"),
            ["certificateExpiresAt"] = Optional(data, "certificateExpiresAt"),
            ["updatedAt"] = Optional(data, "updatedAt")
        };
    }
    static View Queued(string id) => new View { ["jobId"] = id, ["phase"] = "QUEUED", ["percent"] = 0, ["message"] = "operator.configuration.tls.job.queued", ["updatedAt"] = Iso(), ["configuration"] = null };
    static IResult Status(string job)
    {
        if (!Regex.IsMatch(job, @"^tls_[a-f0-9]{32}\z")) throw Reject(400);
        var status = Read("runtime/jobs/" + job + "/status.json");
        if (status == null)
        {
            if (File.Exists(Path.Combine(Root, "inbox/requests", job + ".json"))) return Results.Json(Queued(job));
            throw Reject(404);
        }
        if (status.Text("jobId") != job) throw Reject(503);
        var result = status.Strings("jobId phase message updatedAt");
        result["percent"] = status.CountOf("percent");
        result["configuration"] = status.GetValue("configuration", BsonNull.Value) is Doc data ? Configuration(data, true) : null;
        return Results.Json(result);
    }

    static async Task<IResult> Post(Doc q, string actor, string action)
    {
        var config = q.Strings("mode domain contactEmail certificate privateKey");
        bool enabled = q.Flag("enabled");
        config["enabled"] = enabled;
        config["autoRenew"] = q.Flag("autoRenew");
        var domain = q.Text("domain").ToLowerInvariant();
        var email = q.Text("contactEmail");
        var cert = q.Text("certificate");
        var key = q.Text("privateKey");
        if (actor == "" || actor.Length > 160 || actor.Contains('\n') || actor.Contains('\r') || domain.Length > 253 || email.Length > 254 || Math.Max(cert.Length, key.Length) > 131072 || action != "APPLY" && !enabled || enabled && !Regex.IsMatch(domain, @"^([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]([a-z0-9-]{0,61}[a-z0-9])?$")) throw Reject(400);
        if (q.Text("mode") == "AUTOMATIC")
        {
            if (enabled && !email.Contains('@')) throw Reject(400);
        }
        else
        {
            if (q.Flag("autoRenew") || (cert == "") != (key == "")) throw Reject(400);
            if (enabled && action != "TEST_DOMAIN" && cert == "")
            {
                var installed = Read("runtime/configuration.json");
                if (!installed.Flag("certificateConfigured") || installed.Text("mode") != "MANUAL" || !installed.Text("domain").Equals(domain, StringComparison.OrdinalIgnoreCase)) throw Reject(400);
            }
        }
        var dir = new DirectoryInfo(Path.Combine(Root, "inbox/requests"));
        if (!dir.Exists || dir.LinkTarget != null) throw Reject(503);
        var jobId = "tls_" + Guid.NewGuid().ToString("N");
        var job = Queued(jobId);
        var temp = Path.Combine(dir.FullName, "." + jobId + ".tmp");
        var payload = new { schemaVersion = 1, jobId, action, requestedAt = job["updatedAt"], requestedBy = actor, configuration = config };
        if (!OperatingSystem.IsLinux()) throw Reject(503);
        var opts = new FileStreamOptions { Mode = FileMode.CreateNew, Access = FileAccess.Write, UnixCreateMode = UnixFileMode.UserRead | UnixFileMode.UserWrite };
        var file = new FileStream(temp, opts);
        try
        {
            await using (file)
            {
                await JsonSerializer.SerializeAsync(file, payload);
                file.Flush(true);
            }
            File.Move(temp, Path.Combine(dir.FullName, jobId + ".json"));
        }
        finally { File.Delete(temp); }
        return Results.Json(job, statusCode: 202);
    }

    static async Task<IResult> Handle(HttpContext ctx)
    {
        var user = await Session.Identify(ctx);
        if (!user.Flag("operator")) throw Reject(403);
        var enabled = !ctx.IsDemo() && Env("OPERATOR_TLS_ENABLED").Equals("true", StringComparison.OrdinalIgnoreCase);
        var job = ctx.Request.RouteValues["job"]?.ToString();
        Doc? q = null;
        var action = "APPLY";
        if (!HttpMethods.IsGet(ctx.Request.Method))
        {
            q = await ctx.Body();
            if (HttpMethods.IsPost(ctx.Request.Method))
            {
                if (q.Text("kind") is not ("DOMAIN" or "CERTIFICATE")) throw Reject(400);
                action = "TEST_" + q.Text("kind");
                q = q.Object("configuration");
            }
            else if (q.Text("contactEmail") is { Length: > 0 } email && !Regex.IsMatch(email, @"^[^\s@]+@[^\s@]+(?<!\.)$")) throw Reject(400);
            if (q.Text("mode") is not ("AUTOMATIC" or "MANUAL")) throw Reject(400);
        }
        if (!enabled && job == null && q == null) return Results.Json(Configuration(null, false));
        if (!enabled || !Path.IsPathFullyQualified(Root) || Path.GetDirectoryName(Root) == "/") throw Reject(503);
        try
        {
            if (job != null) return Status(job);
            if (q != null) return await Post(q, user.Text("userId"), action);
            return Results.Json(Configuration(Read("runtime/configuration.json"), true));
        }
        catch (Exception e) when (e is IOException or UnauthorizedAccessException or FormatException) { throw Reject(503); }
    }

    public static void MapTls(this WebApplication app)
    {
        app.MapMethods(Base, ["GET", "PUT"], (Func<HttpContext, Task<IResult>>)Handle);
        app.MapGet(Base + "/jobs/{job}", (Func<HttpContext, Task<IResult>>)Handle);
        app.MapPost(Base + "/tests", (Func<HttpContext, Task<IResult>>)Handle);
    }
}
