using System.Net;
using System.Security.Cryptography;
using System.Text;
using System.Text.RegularExpressions;
namespace MyScoutee;

static class Callback
{
    public static bool Address(string raw)
    {
        if (raw.Length > 2048 || Regex.IsMatch(raw, @"[\s\\#\x00-\x1f]") || !Regex.IsMatch(raw, @"^https://[^/@?#]+(?:[/?]|$)", RegexOptions.IgnoreCase) || !Uri.TryCreate(raw, UriKind.Absolute, out var url) || url.Scheme != "https" || url.Port != 443 || url.UserInfo != "" || url.Host == "" || url.Authority.Contains('%')) return false;
        return !IPAddress.TryParse(url.Host, out var ip) || Images.External(ip);
    }
    public static byte[] Key(string value)
    {
        if (value.Length > 96 || !Regex.IsMatch(value, @"\Awhsec_[A-Za-z0-9+/]+={0,2}\z")) throw new FormatException();
        var raw = value[6..];
        var key = Convert.FromBase64String(raw.PadRight((raw.Length + 3) / 4 * 4, '='));
        if (key.Length is < 24 or > 64) throw new FormatException();
        return key;
    }
    public static async Task<(int Code, string Body)> Send(string url, string sub, string mid, List<string> keys, string body)
    {
        if (!Address(url) || Encoding.UTF8.GetByteCount(body) > 262144) throw new FormatException();
        var at = DateTimeOffset.UtcNow.ToUnixTimeSeconds().ToString();
        var data = Encoding.UTF8.GetBytes(mid + "." + at + "." + body);
        var signature = string.Join(' ', keys.Select(key => "v1," + Convert.ToBase64String(HMACSHA256.HashData(Key(key), data))));
        using var request = new HttpRequestMessage(HttpMethod.Post, url) { Content = new StringContent(body, Encoding.UTF8, "application/json") };
        request.Headers.Add("webhook-id", mid); request.Headers.Add("webhook-timestamp", at); request.Headers.Add("webhook-signature", signature);
        request.Headers.Add("X-MCP-Subscription-Id", sub); request.Headers.Add("Accept", "application/json");
        using var timeout = new CancellationTokenSource(TimeSpan.FromSeconds(5));
        using var response = await Images.Http.SendAsync(request, HttpCompletionOption.ResponseHeadersRead, timeout.Token);
        await using var stream = await response.Content.ReadAsStreamAsync(timeout.Token);
        var buffer = new byte[65537];
        var read = await stream.ReadAtLeastAsync(buffer, buffer.Length, false, timeout.Token);
        if (read == buffer.Length) throw new FormatException();
        return ((int)response.StatusCode, Encoding.UTF8.GetString(buffer, 0, read));
    }
}
