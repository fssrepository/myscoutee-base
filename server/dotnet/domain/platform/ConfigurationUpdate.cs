using System.Text;
using System.Text.RegularExpressions;
using Microsoft.Extensions.DependencyInjection;
namespace MyScoutee;

static class ConfigurationUpdate
{
    static string Field(Doc d, string key, int limit)
    {
        var raw = d.GetValue(key, BsonNull.Value);
        if (raw.IsBsonNull) return "";
        if (!raw.IsString || raw.AsString.EnumerateRunes().Count() > limit || raw.AsString.Trim().Any(char.IsControl)) throw Reject(400);
        return raw.AsString.Trim();
    }
    static string Endpoint(string value, bool local = false)
    {
        if (value.IndexOfAny([' ', '\\']) >= 0 || local && (value.IndexOfAny(['?', '#']) >= 0 || value.Contains("..")) ||
           !Uri.TryCreate(value, UriKind.Absolute, out var uri) || uri.Host == "" ||
           Regex.IsMatch(value, @"\A[^:]+://[^/?#]*@") ||
           uri.Scheme != "https" && !(local && uri.Scheme == "http" && uri.Host is "localhost" or "127.0.0.1" or "[::1]")) throw Reject(400);
        return uri.AbsoluteUri;
    }
    static Doc Firebase(Doc f, Doc source)
    {
        var web = f.Object("publicClient");
        var changed = false;
        foreach (var (key, limit) in new Dictionary<string, int> { { "projectId", 160 }, { "apiKey", 256 }, { "authDomain", 253 }, { "storageBucket", 512 }, { "messagingSenderId", 64 }, { "appId", 256 }, { "measurementId", 64 }, { "vapidKey", 512 } })
        {
            if (!source.Contains(key) || source[key].IsBsonNull) continue;
            var value = Field(source, key, limit);
            if (key == "authDomain" && value != "")
            {
                if (Uri.CheckHostName(value) == UriHostNameType.Unknown) throw Reject(400);
                value = value.ToLowerInvariant();
            }
            var target = key == "projectId" ? f : web;
            changed |= target.GetValue(key, BsonNull.Value) != value;
            target[key] = value;
        }
        f["publicClient"] = web;
        foreach (var k in Deployment.Kinds)
        {
            var raw = source.Text(k + "Credential");
            if (raw.Length > 65536) throw Reject(400);
            if (raw == "") continue;
            f[k + "CredentialEnvelope"] = Credentials.Seal("firebase-" + k + "-credential", raw);
            changed = true;
        }
        if (changed)
        {
            f["active"] = false;
            f["revision"] = f.CountOf("revision") + 1L;
            f["activatedAt"] = BsonNull.Value;
            foreach (var k in Deployment.Kinds) f[k + "TestedAt"] = f[k + "TestedRevision"] = BsonNull.Value;
        }
        return f;
    }
    internal static bool ValidPrivacyContact(string owner, string mail) =>
        (owner == "") == (mail == "") && owner.EnumerateRunes().Count() <= 160 && Encoding.UTF8.GetByteCount(mail) <= 254 &&
        !owner.Any(char.IsControl) && !mail.Any(char.IsControl) &&
        (mail == "" || mail == mail.ToLowerInvariant() && Regex.IsMatch(mail, @"\A[^\s@]+@[^\s@][^\s@.]*\.[^\s@]+\z"));

    internal static BsonArray SocialLinks(BsonArray links, bool stored = false)
    {
        HashSet<string> urls = [], providers = [];
        BsonArray social = [];
        foreach (var raw in links)
        {
            if (raw is not Doc item) throw Reject(400);
            Doc row = new() { { "provider", Field(item, "provider", 32).ToLowerInvariant() }, { "url", Field(item, "url", 2048) }, { "label", Field(item, "label", 80) } };
            if (!Regex.IsMatch(row.Text("provider"), @"\A[a-z0-9][a-z0-9._-]*\z") || row.Text("label") == "") throw Reject(400);
            row["icon"] = Field(item, "icon", 64) is { Length: > 0 } icon ? new BsonString(icon) : BsonNull.Value;
            row["handle"] = Field(item, "handle", 80) is { Length: > 0 } handle ? new BsonString(handle) : BsonNull.Value;
            if (!stored && social.Contains(row)) continue;
            var url = Endpoint(row.Text("url"));
            if (!urls.Add(stored ? row.Text("url") : url) || !providers.Add(row.Text("provider"))) throw Reject(400);
            social.Add(row);
        }
        return social;
    }

    public static async Task Save(HttpContext ctx, Doc doc)
    {
        var data = await ctx.Body();
        if (data.GetValue("adminEmails", BsonNull.Value) is not BsonArray { Count: <= 32 } admins ||
           data.GetValue("socialLinks", BsonNull.Value) is not BsonArray { Count: <= 12 } links ||
           data.GetValue("branding", BsonNull.Value) is not Doc b) throw Reject(400);
        if (admins.Any(v => !v.IsString || v.AsString.Length > 254 || !Regex.IsMatch(v.AsString.Trim(), @"\A[^\s@]+@[^\s@]+\z"))) throw Reject(400);
        var emails = new BsonArray(admins.Select(v => v.AsString.Trim().ToLowerInvariant()).Distinct());
        var social = SocialLinks(links);
        var name = Field(b, "productName", 80);
        var logo = Field(b, "logoUrl", 2048);
        if (b.GetValue("logoCharacterIndex", 0) is not BsonInt32 i || name == "" || i.Value < -1 || i.Value >= name.EnumerateRunes().Count() ||
            !b.Contains("logoUrl") || b["logoUrl"].IsBsonNull || b.Text("homeLabel").Length > 120) throw Reject(400);
        if (logo is not ("" or "assets/logo/heart.webp" or "assets/logo/heart.png") && !Regex.IsMatch(logo, @"\A/media/public\?(?:[^ #\\]*&)?key=[^ #\\]+\z")) throw Reject(400);
        var brand = doc.Object("branding").DeepClone().AsBsonDocument;
        brand["productName"] = name;
        brand["logoUrl"] = logo;
        brand["logoCharacterIndex"] = i;
        brand["revision"] = brand.CountOf("revision") + 1L;
        Doc changes = new() { { "branding", brand }, { "socialLinks", social }, { "updatedAt", Iso() } };
        if (data.GetValue("privacyContact", BsonNull.Value) is Doc contact)
        {
            var owner = Field(contact, "dataControllerName", 160);
            var mail = Field(contact, "privacyContactEmail", 254).ToLowerInvariant();
            if (!ValidPrivacyContact(owner, mail)) throw Reject(400);
            changes["privacyContact"] = new Doc { { "dataControllerName", owner }, { "privacyContactEmail", mail } };
        }
        if (data.GetValue("integration", BsonNull.Value) is Doc integration)
        {
            var value = Field(integration, "publicBaseUrl", 2048);
            if (value != "") Endpoint(value, true);
            changes["integration"] = new Doc("publicBaseUrl", value.TrimEnd('/'));
        }
        if (data.GetValue("firebase", BsonNull.Value) is Doc fb) changes["firebase"] = Firebase(doc.Object("firebase"), fb);
        var db = ctx.Db();
        var match = new Doc { { "_id", doc["_id"] }, { "version", doc["version"] } };
        if ((await db.Table("deploymentConfigurations").UpdateOneAsync(match, new Doc { { "$set", changes }, { "$inc", new Doc("version", 1) } })).MatchedCount == 0) throw Reject(409);
        doc.Merge(changes, true);
        var settings = new Doc { { "adminEmails", emails }, { "adminAccessEnabled", true }, { "updatedDate", doc["updatedAt"] } };
        var saved = await db.Table("appSettings").FindOneAndUpdateAsync(new Doc("settingsKey", "global"), new Doc("$set", settings), new FindOneAndUpdateOptions<Doc> { ReturnDocument = ReturnDocument.After }) ?? throw Reject(503);
        ctx.RequestServices.GetRequiredService<Catalog>().SetSettings(db, saved);
    }
}
