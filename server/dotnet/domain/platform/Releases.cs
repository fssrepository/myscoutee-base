using System.Globalization;
using System.Net.Security;
using System.Security.Cryptography;
using System.Security.Cryptography.X509Certificates;
using System.Text;
using System.Text.Json;
using System.Text.RegularExpressions;
using Org.BouncyCastle.Crypto.Parameters;
using Org.BouncyCastle.Crypto.Signers;
using Org.BouncyCastle.Security;

namespace MyScoutee;

public static partial class Updates
{
    static string Setting(string key, string defaultValue = "") => Env("OPERATOR_UPDATE_" + key, defaultValue);
    static bool Flag(string key) => Setting(key).Equals("true", StringComparison.OrdinalIgnoreCase);
    static readonly Doc Spec = Doc.Parse(File.ReadAllText(Path.Combine(AppContext.BaseDirectory, "../../resources/platform/update.json")));
    static readonly string Package = Spec.Text("package");
    static readonly string Current = Env("MYSCOUTEE_VERSION", "1.6.0");
    static readonly string Root = Setting("STATE_DIR", "/var/lib/" + Package + "/update");
    static readonly string Repo = Setting("GITHUB_REPOSITORY", "fssrepository/" + Package);
    static readonly string Download = Setting("RELEASE_DOWNLOAD_ORIGIN", "https://github.com").TrimEnd('/');
    static readonly string Api = Setting("RELEASE_API_ORIGIN", "https://api.github.com").TrimEnd('/');
    static readonly Regex JobId = new(@"^upd_[0-9a-f]{32}\z");
    static readonly Regex Hash = new(@"^sha256:[a-f0-9]{64}\z");
    static readonly Regex Release = new(@"^(0|[1-9]\d*)(\.(0|[1-9]\d*)){2}(-qa\.[1-9]\d*)?\z");
    static Version VersionOf(string v)
    {
        if (!Release.IsMatch(v)) throw Reject(502);
        var fields = v.Split("-qa.");
        if (!Version.TryParse(fields[0] + "." + (fields.Length == 1 ? int.MaxValue.ToString() : fields[1]), out var ver)) throw Reject(502);
        return ver;
    }
    static string Digest(byte[] bytes) => Convert.ToHexStringLower(SHA256.HashData(bytes));
    static Doc Json(byte[] raw)
    {
        using var json = JsonDocument.Parse(raw);
        return ReadValue(json.RootElement) as Doc ?? throw Reject(502);
    }
    static bool Folder(string path)
    {
        var info = new DirectoryInfo(path);
        if (!Path.IsPathFullyQualified(path) || info.LinkTarget != null || File.Exists(path)) throw Reject(500);
        return info.Exists;
    }
    static byte[]? Read(string path, int limit = 65536)
    {
        if (!Folder(Path.GetDirectoryName(path)!)) return null;
        var info = new FileInfo(path);
        if (!info.Exists || info.LinkTarget != null) return null;
        if (info.Length > limit) throw Reject(500);
        using var stream = File.OpenRead(path);
        var bytes = new byte[info.Length];
        stream.ReadExactly(bytes);
        return bytes;
    }
    static Doc Decode(byte[] raw, string id)
    {
        var data = Json(raw);
        if (data.CountOf("schemaVersion") != 1 || data.Text("jobId") != id || data.Text("phase") == "" || data.GetValue("percent", BsonNull.Value) is not BsonInt32 pct || pct.Value < 0 || pct.Value > 100) throw Reject(500);
        var row = new Doc();
        foreach (var k in Spec.List("statusFields")) row[k.AsString] = data.GetValue(k.AsString, BsonNull.Value);
        return row;
    }
    static Doc? Status(string area, string id) => Folder(Path.Combine(Root, area)) && Read(Path.Combine(Root, area, id, "status.json")) is byte[] data ? Decode(data, id) : null;
    static View? Recovery()
    {
        try
        {
            if (Read(Path.Combine(Root, "runtime", "recovery.json"), 4096) is not byte[] data) return null;
            var row = Json(data);
            if (row.Text("fromVersion") != Current || !JobId.IsMatch(row.Text("jobId")) || !Release.IsMatch(row.Text("targetVersion")) || !Hash.IsMatch(row.Text("artifactSha256"))) return null;
            return row.Strings("jobId fromVersion targetVersion artifactSha256");
        }
        catch (Exception e) when (e is IOException or BadHttpRequestException or JsonException) { return null; }
    }
    static IEnumerable<string> Jobs(string area)
    {
        var path = Path.Combine(Root, area);
        if (!Folder(path)) yield break;
        var count = 0;
        foreach (var entry in new DirectoryInfo(path).EnumerateDirectories())
        {
            if (++count > 10000) throw Reject(500);
            if (entry.LinkTarget == null && JobId.IsMatch(entry.Name)) yield return entry.Name;
        }
    }
    static View Overview(bool demo)
    {
        var result = new View { { "enabled", !demo && Flag("ENABLED") }, { "currentVersion", Current }, { "latestJob", null }, { "rollback", null } };
        if (demo || !Folder(Root)) return result;
        var rows = new Dictionary<string, (DateTimeOffset Updated, DateTimeOffset Requested, bool Worker, Doc Row)>();
        foreach (var area in new[] { "staging", "jobs" }) foreach (var id in Jobs(area))
        {
            try
            {
                if (Status(area, id) is Doc row && DateTimeOffset.TryParse(row.Text("updatedAt"), out var updated) && DateTimeOffset.TryParse(row.Text("requestedAt"), out var requested)) rows[id] = (updated, requested, area == "jobs", row);
            }
            catch (Exception e) when (e is IOException or BadHttpRequestException or JsonException) { }
        }
        if (rows.Count > 0) result["latestJob"] = BsonTypeMapper.MapToDotNetValue(rows.MaxBy(kv => (kv.Value.Updated, kv.Value.Requested, kv.Value.Worker, kv.Key)).Value.Row);
        result["rollback"] = Recovery();
        return result;
    }
    static object Job(string id, bool events, int after, int limit)
    {
        if (!JobId.IsMatch(id) || after < 0 || limit is < 1 or > 100) throw Reject(400);
        if (!Folder(Root)) throw Reject(404);
        var row = Status("jobs", id);
        if (row == null)
        {
            row = Status("staging", id);
            var rejected = Path.Combine(Root, "requests", "rejected");
            if (Folder(Path.Combine(Root, "requests")) && Folder(rejected) && Directory.EnumerateFiles(rejected, "*-" + id + ".json").Any())
            {
                row ??= new Doc { { "schemaVersion", 1 }, { "jobId", id } };
                row["phase"] = "REJECTED"; row["percent"] = 100; row["message"] = Spec.Object("messages").Text("REJECTED"); row["updatedAt"] = Iso();
                row["monitorToken"] = row["backupPath"] = BsonNull.Value;
            }
        }
        if (row == null) throw Reject(404);
        if (!events) return BsonTypeMapper.MapToDotNetValue(row);
        int count = 0;
        Doc? last = null;
        var items = new List<object>();
        void Add(Doc item)
        {
            last = item;
            if (++count > after && items.Count < limit) items.Add(new { sequence = count, status = BsonTypeMapper.MapToDotNetValue(item) });
        }
        foreach (var area in new[] { "staging", "jobs" })
        {
            if (!Folder(Path.Combine(Root, area)) || Read(Path.Combine(Root, area, id, "events.ndjson"), 16 << 20) is not byte[] data) continue;
            using var reader = new StringReader(Encoding.UTF8.GetString(data));
            int n = 0;
            while (reader.ReadLine() is string line)
            {
                if (++n > 10000) throw Reject(500);
                if (string.IsNullOrWhiteSpace(line)) continue;
                try { Add(Decode(Encoding.UTF8.GetBytes(line), id)); }
                catch (Exception e) when (e is BadHttpRequestException or JsonException) { break; }
            }
        }
        if (last == null || last["phase"] != row["phase"] || last["percent"] != row["percent"] || last["updatedAt"] != row["updatedAt"]) Add(row);
        return new { items, nextAfter = items.Count == 0 ? Math.Min(after, count) : after + items.Count, terminal = Spec.List("terminal").Contains(row["phase"]) };
    }
    static byte[] Canonical(string prefix, Doc m, string fields)
    {
        var sb = new StringBuilder(prefix).Append('\n');
        foreach (var field in Spec.List(fields))
        {
            var raw = m.GetValue(field.AsString, BsonNull.Value);
            var value = raw.BsonType switch { BsonType.Null => "", BsonType.Boolean => raw.AsBoolean ? "true" : "false", BsonType.Int32 or BsonType.Int64 => raw.ToInt64().ToString(CultureInfo.InvariantCulture), BsonType.String => raw.AsString, _ => throw Reject(502) };
            if (value.Contains('\n') || value.Contains('\r')) throw Reject(502);
            sb.Append(value).Append('\n');
        }
        return Encoding.UTF8.GetBytes(sb.ToString());
    }
    static byte[] Decode64(string value)
    {
        var b = Convert.FromBase64String(value);
        if (b.Length == 0 || Convert.ToBase64String(b) != value) throw Reject(502);
        return b;
    }
    static void Check(Ed25519PublicKeyParameters key, byte[] content, string signature)
    {
        var signer = new Ed25519Signer();
        signer.Init(false, key);
        signer.BlockUpdate(content, 0, content.Length);
        if (!signer.VerifySignature(Decode64(signature))) throw Reject(502);
    }
    static Doc Validate(Doc envelope)
    {
        if (envelope.ElementCount != 3 || envelope.CountOf("schemaVersion") != 1) throw Reject(502);
        var der = Read(Setting("RELEASE_PUBLIC_KEY_PATH", "/etc/" + Package + "/update/release-public-key.pem"), 4096) ?? throw Reject(428);
        if (der.AsSpan().StartsWith("-----"u8))
        {
            var pem = Encoding.ASCII.GetString(der).Trim();
            var parts = PemEncoding.Find(pem);
            if (pem[parts.Label] != "PUBLIC KEY" || pem[parts.Location] != pem) throw Reject(502);
            der = Convert.FromBase64String(pem[parts.Base64Data]);
        }
        if (PublicKeyFactory.CreateKey(der) is not Ed25519PublicKeyParameters key) throw Reject(502);
        var raw = Decode64(envelope.Text("manifestBase64"));
        Check(key, [.. "myscoutee-update-catalog-v1\n"u8, .. raw], envelope.Text("signature"));
        var m = Json(raw);
        if (m.Text("manifest_version") != "1" || m.Text("status") != "AVAILABLE" || m["backup_required"] != BsonBoolean.False || m.Text("package_signing_key_id") != "pkey_" + Digest(der)[..32] ||
        m["artifact_size_bytes"].BsonType is not (BsonType.Int32 or BsonType.Int64) || m["artifact_size_bytes"].ToInt64() < 1 || m["artifact_size_bytes"].ToInt64() > long.Parse(Setting("MAX_ARTIFACT_BYTES", "4294967296")) ||
        m["expected_downtime_seconds"].BsonType is not (BsonType.Int32 or BsonType.Int64) || m["expected_downtime_seconds"].ToInt64() < 0 ||
        !Regex.IsMatch(m.Text("channel"), @"^[a-z][a-z0-9._-]{0,31}\z") || !Hash.IsMatch(m.Text("artifact_sha256")) ||
        VersionOf(m.Text("minimum_compatible_version")) > VersionOf(m.Text("maximum_compatible_version")) ||
        !m.Text("published_at").EndsWith('Z') || !DateTimeOffset.TryParse(m.Text("published_at"), out _)) throw Reject(502);
        Check(key, Canonical("myscoutee-release-package-v1", m, "packageFields"), m.Text("package_signature"));
        var hash = Digest(Canonical("myscoutee-registry-update-manifest-v1", m, "manifestFields"));
        var view = new Doc { { "packageSigningKeyConfigured", true }, { "packageSigningKeyMatches", true }, { "packageSignatureVerified", true } };
        foreach (var f in Spec.List("manifestFields"))
        {
            var k = f.AsString;
            view[Regex.Replace(k, "_([a-z])", x => x.Groups[1].Value.ToUpperInvariant())] = m.GetValue(k, BsonNull.Value).IsBsonNull ? "" : m[k];
        }
        return new Doc { { "sequence", 1 }, { "announcementId", "ann_" + hash[..32] }, { "kind", "UPDATE" }, { "severity", "NOTICE" }, { "publishedAt", m["published_at"] }, { "expiresAt", BsonNull.Value }, { "titleKey", BsonNull.Value }, { "bodyKey", BsonNull.Value }, { "localizations", new BsonArray() }, { "links", new BsonArray() }, { "announcementHash", "sha256:" + hash }, { "updateManifestHash", "sha256:" + hash }, { "updateManifest", view } };
    }
    static HttpClient NewClient()
    {
        var handler = new SocketsHttpHandler { UseProxy = false, AllowAutoRedirect = false, ConnectTimeout = TimeSpan.FromSeconds(10), PooledConnectionLifetime = TimeSpan.FromMinutes(3) };
        var ca = Setting("TLS_CA_CERTIFICATE");
        if (ca != "")
        {
            var policy = new X509ChainPolicy { TrustMode = X509ChainTrustMode.CustomRootTrust, RevocationMode = X509RevocationMode.NoCheck };
            policy.CustomTrustStore.ImportFromPemFile(ca);
            handler.SslOptions = new SslClientAuthenticationOptions { CertificateChainPolicy = policy };
        }
        var client = new HttpClient(handler) { Timeout = TimeSpan.FromSeconds(30) };
        client.DefaultRequestHeaders.UserAgent.ParseAdd("MyScoutee/1.6");
        client.DefaultRequestHeaders.Accept.ParseAdd("application/octet-stream, application/vnd.github+json");
        return client;
    }
    static readonly Lazy<HttpClient> Client = new(NewClient);
    static async Task<byte[]> Load(string url, long limit, CancellationToken cancel, Func<ReadOnlyMemory<byte>, long, Task>? write = null)
    {
        if (!new[] { Api, Download }.All(s => Regex.IsMatch(s, @"^https://[a-zA-Z0-9.-]+(:[1-9]\d*)?\z"))) throw Reject(502);
        var allowed = new HashSet<string> { Download };
        if (write == null) allowed.Add(Api);
        if (Download == "https://github.com") allowed.UnionWith(["https://release-assets.githubusercontent.com", "https://objects.githubusercontent.com"]);
        var location = new Uri(url);
        using var timeout = CancellationTokenSource.CreateLinkedTokenSource(cancel);
        timeout.CancelAfter(TimeSpan.FromSeconds(write == null ? 30 : 1800));
        for (int i = 0; i < 6; i++)
        {
            if (location.UserInfo != "" || location.Fragment != "" || !allowed.Contains(location.GetLeftPart(UriPartial.Authority))) throw Reject(502);
            using var res = await Client.Value.GetAsync(location, HttpCompletionOption.ResponseHeadersRead, timeout.Token);
            if ((int)res.StatusCode is 301 or 302 or 303 or 307 or 308)
            {
                location = new Uri(location, res.Headers.Location ?? throw Reject(502));
                continue;
            }
            if ((int)res.StatusCode != 200) throw Reject(502);
            await using var stream = await res.Content.ReadAsStreamAsync(timeout.Token);
            using var data = new MemoryStream();
            var buf = new byte[65536];
            int n; long size = 0;
            while ((n = await stream.ReadAsync(buf, timeout.Token)) != 0)
            {
                if ((size += n) > limit) throw Reject(502);
                if (write == null) data.Write(buf, 0, n); else await write(buf.AsMemory(0, n), size);
            }
            if (write != null && size != limit) throw Reject(502);
            return data.ToArray();
        }
        throw Reject(502);
    }
    static bool Matches(string name, string v)
    {
        var prefix = Package + "_" + v + "-dotnet_";
        return name.StartsWith(prefix, StringComparison.Ordinal) && Regex.IsMatch(name[prefix.Length..], @"^[a-z0-9][a-z0-9-]{0,31}\.deb\z");
    }
    static async Task<Doc?> CatalogItem(string? exact, CancellationToken cancel)
    {
        if (exact != null && !Release.IsMatch(exact)) throw Reject(400);
        if (!Regex.IsMatch(Repo, @"^[\w.-]+/[\w.-]+\z")) throw Reject(503);
        try
        {
            using var json = JsonDocument.Parse(await Load(Api + "/repos/" + Repo + "/releases?per_page=100", 2 << 20, cancel));
            if (ReadValue(json.RootElement) is not BsonArray rows) throw Reject(502);
            Doc? best = null;
            Version? latest = null;
            foreach (var row in rows.OfType<Doc>())
            {
                var tag = row.Text("tag_name");
                var v = tag.StartsWith('v') ? tag[1..] : tag;
                if (row.Flag("draft") || row.Flag("prerelease") && !Flag("INCLUDE_PRERELEASES") || exact != null && exact != v || !row.List("assets").OfType<Doc>().Any(a => Matches(a.Text("name"), v))) continue;
                var rank = VersionOf(v);
                if (latest == null || rank > latest) { latest = rank; best = row; }
            }
            if (best == null && exact != null) throw Reject(409);
            if (best == null) return null;
            var path = Download + "/" + Repo + "/releases/download/" + best.Text("tag_name") + "/";
            const string file = "myscoutee-update-dotnet.json";
            var files = best.List("assets").OfType<Doc>().Where(a => a.Text("name") == file).ToList();
            if (files.Count == 0) throw Reject(412);
            if (files.Count != 1 || files[0].Text("browser_download_url") != path + file) throw Reject(502);
            var item = Validate(Json(await Load(path + file, 256 << 10, cancel)));
            var m = item.Object("updateManifest");
            var ver = m.Text("releaseVersion");
            if (best.Text("tag_name").TrimStart('v') != ver || !best.List("assets").OfType<Doc>().Any(a => a.Text("browser_download_url") == m.Text("artifactUrl") && a["size"].ToInt64() == m["artifactSizeBytes"].ToInt64() && path + a.Text("name") == m.Text("artifactUrl") && Matches(a.Text("name"), ver))) throw Reject(502);
            return item;
        }
        catch (BadHttpRequestException) { throw; }
        catch (Exception) { throw Reject(502); }
    }
}
