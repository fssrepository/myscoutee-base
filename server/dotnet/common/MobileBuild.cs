using System.Text.RegularExpressions;

namespace MyScoutee;

static partial class MobileBuild
{
    static readonly string FileName = Env("MOBILE_BUILD_FILE", "/etc/myscoutee/update/mobile-builds.properties");
    static readonly Dictionary<string, string> Published = new();
    static long expires;
    [GeneratedRegex(@"(?:^| )MyScouteeMobile/(Android|iOS) MyScouteeBuild/(apk|play|huawei|ios)/([1-9][0-9]{0,9})$")]
    private static partial Regex Client();

    static int Latest(string channel)
    {
        lock (Published)
        {
            var now = Environment.TickCount64;
            if (now >= expires)
            {
                expires = now + 5000;
                Published.Clear();
                try
                {
                    foreach (var line in File.ReadLines(FileName))
                    {
                        var where = line.IndexOf('=');
                        if (where > 0) Published[line[..where].Trim()] = line[(where + 1)..].Trim();
                    }
                }
                catch (Exception ex) when (ex is IOException or UnauthorizedAccessException) { Published.Clear(); }
            }
            var value = Published.TryGetValue(channel, out var build) ? build : Env($"MOBILE_{channel.ToUpperInvariant()}_BUILD");
            return int.TryParse(value, out var latest) ? latest : 0;
        }
    }

    public static void Advertise(HttpContext ctx)
    {
        var agent = ctx.Request.Headers.UserAgent.ToString();
        if (!agent.Contains("MyScouteeBuild/", StringComparison.Ordinal)) return;
        var match = Client().Match(agent);
        if (!match.Success) return;
        var channel = match.Groups[2].Value;
        if ((match.Groups[1].Value == "iOS") != (channel == "ios")) return;
        var latest = Latest(channel);
        if (latest > long.Parse(match.Groups[3].Value)) ctx.Response.Headers["X-MyScoutee-Mobile-Build"] = $"{channel}/{latest}";
    }
}
