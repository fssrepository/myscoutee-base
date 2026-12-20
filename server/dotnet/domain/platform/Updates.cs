using Microsoft.Extensions.DependencyInjection;
using System.Security.Cryptography;
using System.Text;
using System.Text.Json;
using System.Text.RegularExpressions;

namespace MyScoutee;

public static partial class Updates
{
    static async Task Publish(Store store, Catalog catalog, IEnumerable<IMongoDatabase> databases, Doc? item)
    {
        if (item == null) return;
        var tag = item.Object("updateManifest").Text("releaseVersion");
        if (VersionOf(tag) > VersionOf(Current)) foreach (var db in databases) await ReleaseAlerts.Notify(store, catalog, db, tag);
    }
    internal static async Task Check(Store store, Catalog catalog, CancellationToken cancel)
    {
        var path = Setting("RELEASE_PUBLIC_KEY_PATH", "/etc/" + Package + "/update/release-public-key.pem");
        if (File.Exists(path) && new FileInfo(path).LinkTarget == null)
            await Publish(store, catalog, new[] { store.Real, store.Demo }.Distinct(), await CatalogItem(null, cancel));
    }
    const string Base = "/operator/updates";
    static string Hex(int size) => Convert.ToHexStringLower(RandomNumberGenerator.GetBytes(size));
    static readonly SemaphoreSlim Gate = new(1, 1);
    static FileStream Create(string path, FileMode mode = FileMode.CreateNew)
    {
        var options = new FileStreamOptions { Mode = mode, Access = FileAccess.Write, Share = FileShare.Read };
        if (!OperatingSystem.IsWindows()) options.UnixCreateMode = UnixFileMode.UserRead | UnixFileMode.UserWrite;
        return new FileStream(path, options);
    }
    static void Record(string path, byte[] content, bool replace = false)
    {
        var tmp = Path.Combine(Path.GetDirectoryName(path)!, "." + Hex(16) + ".tmp");
        try
        {
            using (var f = Create(tmp))
            {
                f.Write(content); f.Flush(true);
            }
            File.Move(tmp, path, replace);
        }
        finally { File.Delete(tmp); }
    }
    static void Progress(string folder, View row, string phase, int percent)
    {
        row["phase"] = phase; row["percent"] = percent; row["updatedAt"] = Iso(); row["message"] = Spec.Object("messages").Text(phase);
        var content = JsonSerializer.SerializeToUtf8Bytes(row);
        Record(Path.Combine(folder, "status.json"), content, true);
        var log = Path.Combine(folder, "events.ndjson");
        if (new FileInfo(log).LinkTarget != null) throw Reject(500);
        using var f = Create(log, FileMode.Append);
        f.Write(content); f.WriteByte(10); f.Flush(true);
    }
    static async Task Stage(string path, View row, Doc m, string? prior, CancellationToken cancel)
    {
        var partial = Path.Combine(path, ".artifact.part");
        bool sent = false;
        try
        {
            Progress(path, row, "DOWNLOADING", 10);
            long size = m["artifactSizeBytes"].ToInt64();
            using (var stream = Create(partial))
            {
                using var hash = IncrementalHash.CreateHash(HashAlgorithmName.SHA256);
                await Load(m.Text("artifactUrl"), size, cancel, async (chunk, total) =>
                {
                    await stream.WriteAsync(chunk, cancel);
                    hash.AppendData(chunk.Span);
                    int percent = 10 + (int)(total * 50 / size);
                    if (percent >= (int)row["percent"]! + 5) Progress(path, row, "DOWNLOADING", percent);
                });
                if ("sha256:" + Convert.ToHexStringLower(hash.GetHashAndReset()) != m.Text("artifactSha256")) return;
                stream.Flush(true);
            }
            File.Move(partial, Path.Combine(path, "myscoutee.deb"));
            Progress(path, row, "STAGING", 65);
            Record(Path.Combine(Root, "requests", row["jobId"] + ".json"), JsonSerializer.SerializeToUtf8Bytes(new
            {
                schema_version = 1,
                job_id = row["jobId"],
                requested_at = row["requestedAt"],
                requested_by = row["requestedBy"],
                manifest_hash = row["manifestHash"],
                release_version = m.Text("releaseVersion"),
                channel = m.Text("channel"),
                artifact_name = "myscoutee.deb",
                artifact_size_bytes = size,
                artifact_sha256 = m.Text("artifactSha256"),
                package_signing_key_id = m.Text("packageSigningKeyId"),
                package_signature = m.Text("packageSignature"),
                rollback_job_id = prior
            }));
            sent = true;
            Progress(path, row, "AWAITING_HOST", 70);
        }
        catch (Exception e) { Console.Error.WriteLine("Update staging failed: " + e.GetType().Name); }
        finally
        {
            try
            {
                if (!sent) { File.Delete(partial); Progress(path, row, "FAILED", 100); }
            }
            finally { Gate.Release(); }
        }
    }
    static async Task<IResult> Approve(HttpContext ctx, string actor, string? prior, CancellationToken stopping)
    {
        if (actor == "" || actor.Length > 160 || actor.Contains('\n') || actor.Contains('\r')) throw Reject(400);
        var id = prior == null ? (await ctx.Body()).Text("announcementId") : "";
        if (ctx.IsDemo() || !Flag("ENABLED")) throw Reject(409);
        View? point = null;
        if (prior != null)
        {
            if (!JobId.IsMatch(prior)) throw Reject(400);
            point = Folder(Root) ? Recovery() : null;
            if (point == null || point["jobId"] as string != prior) throw Reject(409);
        }
        else if (!Regex.IsMatch(id, @"^ann_[0-9a-f]{32}\z")) throw Reject(400);
        var item = await CatalogItem(point?["targetVersion"] as string, ctx.RequestAborted) ?? throw Reject(409);
        var m = item.Object("updateManifest");
        if (point != null)
        {
            if (m.Text("artifactSha256") != point["artifactSha256"] as string) throw Reject(409);
        }
        else if (item.Text("announcementId") != id || VersionOf(Current) < VersionOf(m.Text("minimumCompatibleVersion")) || VersionOf(Current) > VersionOf(m.Text("maximumCompatibleVersion")) || VersionOf(m.Text("releaseVersion")) <= VersionOf(Current)) throw Reject(409);
        if (!Gate.Wait(0)) throw Reject(409);
        try
        {
            foreach (var area in new[] { "", "jobs", "requests", "staging" })
            {
                var path = Path.Combine(Root, area);
                if (!Folder(path)) Directory.CreateDirectory(path);
            }
            if (Directory.EnumerateFiles(Path.Combine(Root, "requests"), "upd_*.json").Any() || Jobs("jobs").Any(k => Status("jobs", k) is Doc row && !Spec.List("terminal").Contains(row["phase"]))) throw Reject(409);
            var staging = Path.Combine(Root, "staging");
            if (!long.TryParse(Setting("STAGING_SAFETY_RESERVE_BYTES", "536870912"), out long reserve) || reserve < 0 || new DriveInfo(staging).AvailableFreeSpace - reserve < m["artifactSizeBytes"].ToInt64()) throw Reject(507);
            var job = "upd_" + Hex(16);
            var folder = Path.Combine(staging, job);
            if (OperatingSystem.IsWindows()) Directory.CreateDirectory(folder);
            else Directory.CreateDirectory(folder, UnixFileMode.UserRead | UnixFileMode.UserWrite | UnixFileMode.UserExecute);
            var initial = new View { { "schemaVersion", 1 }, { "jobId", job }, { "requestedAt", Iso() }, { "requestedBy", actor }, { "currentVersion", Current }, { "targetVersion", m.Text("releaseVersion") }, { "manifestHash", item.Text("updateManifestHash") }, { "channel", m.Text("channel") }, { "artifactSha256", m.Text("artifactSha256") }, { "backupPath", null }, { "monitorToken", null } };
            Progress(folder, initial, "CHECKING", 5);
            var response = new View(initial);
            if (Flag("MONITOR_ENABLED"))
            {
                var token = Hex(32);
                Record(Path.Combine(folder, "monitor.json"), JsonSerializer.SerializeToUtf8Bytes(new { jobId = job, tokenSha256 = Digest(Encoding.UTF8.GetBytes(token)), expiresAt = DateTimeOffset.UtcNow.ToUnixTimeSeconds() + 3600 }));
                response["monitorToken"] = token;
            }
            _ = Stage(folder, initial, m, prior, stopping);
            return Results.Json(response, statusCode: 202);
        }
        catch { Gate.Release(); throw; }
    }
    public static void MapUpdates(this WebApplication app)
    {
        async Task<IResult> Handle(HttpContext ctx)
        {
            var user = await Session.Identify(ctx);
            if (!user.Flag("operator")) throw Reject(403);
            var id = ctx.Request.RouteValues["id"]?.ToString();
            if (HttpMethods.IsPost(ctx.Request.Method)) return await Approve(ctx, user.Text("userId"), id, app.Lifetime.ApplicationStopping);
            if (ctx.Request.Path.StartsWithSegments(Base + "/releases"))
            {
                var version = ctx.Request.RouteValues["version"]?.ToString();
                var item = await CatalogItem(version, ctx.RequestAborted);
                if (version != null) return Results.Json(BsonTypeMapper.MapToDotNetValue(item!));
                await Publish(ctx.Databases(), ctx.RequestServices.GetRequiredService<Catalog>(), [ctx.Db()], item);
                return Results.Json(new { checkedAt = Iso(), items = item == null ? Array.Empty<object>() : new[] { BsonTypeMapper.MapToDotNetValue(item) } });
            }
            if (id == null) return Results.Json(Overview(ctx.IsDemo()));
            if (ctx.IsDemo()) throw Reject(409);
            return Results.Json(Job(id, ctx.Request.Path.Value!.EndsWith("/events"), ctx.Number("after", 0), ctx.Number("limit", 50)));
        }
        foreach (var suffix in new[] { "", "/jobs/{id}", "/jobs/{id}/events", "/releases", "/releases/{version}" }) app.MapGet(Base + suffix, (Func<HttpContext, Task<IResult>>)Handle);
        app.MapPost(Base, (Func<HttpContext, Task<IResult>>)Handle);
        app.MapPost(Base + "/jobs/{id}/rollback", (Func<HttpContext, Task<IResult>>)Handle);
    }
}
