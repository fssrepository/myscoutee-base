using System.Net;
using System.Net.Sockets;
using System.Diagnostics;
namespace MyScoutee;

static class Images
{
    internal static bool External(IPAddress ip)
    {
        if (ip.IsIPv4MappedToIPv6) ip = ip.MapToIPv4();
        if (IPAddress.IsLoopback(ip)) return false;
        var b = ip.GetAddressBytes();
        if (b.Length == 16) return (b[0] & 0xe0) == 0x20 && !(b[0] == 0x20 && (b[1] == 2 || b[1] == 1 && (b[2] < 2 || b[2] == 13 && b[3] == 184))) && !(b[0] == 0x3f && b[1] == 255 && b[2] < 16);
        return !(b[0] == 192 && (b[1] == 0 || b[1] == 88 && b[2] == 99) || b[0] == 198 && (b[1] == 18 || b[1] == 19 || b[1] == 51 && b[2] == 100) || b[0] == 203 && b[1] == 0 && b[2] == 113) && b[0] is not (0 or 10 or 127 or >= 224) &&
           !(b[0] == 169 && b[1] == 254 || b[0] == 192 && b[1] == 168 || b[0] == 172 && b[1] is >= 16 and <= 31 || b[0] == 100 && b[1] is >= 64 and <= 127);
    }
    internal static readonly HttpClient Http = new(new SocketsHttpHandler
    {
        UseProxy = false,
        AllowAutoRedirect = false,
        UseCookies = false,
        ConnectTimeout = TimeSpan.FromSeconds(5),
        ConnectCallback = async (ctx, cancel) =>
        {
            var addresses = await Dns.GetHostAddressesAsync(ctx.DnsEndPoint.Host, cancel);
            if (addresses.Length == 0 || !addresses.All(External)) throw new HttpRequestException();
            var socket = new Socket(SocketType.Stream, ProtocolType.Tcp);
            try
            {
                await socket.ConnectAsync(addresses, ctx.DnsEndPoint.Port, cancel);
                return new NetworkStream(socket, ownsSocket: true);
            }
            catch { socket.Dispose(); throw; }
        }
    });
    public static async Task<(byte[] Bytes, string Mime)?> Download(string raw, CancellationToken cancel)
    {
        if (!Uri.TryCreate(raw, UriKind.Absolute, out var url)) return null;
        try
        {
            using var deadline = CancellationTokenSource.CreateLinkedTokenSource(cancel);
            deadline.CancelAfter(TimeSpan.FromSeconds(8));
            for (var hop = 0; hop < 4; hop++)
            {
                if (url.Scheme is not ("https" or "http") || url.UserInfo != "" || url.IsLoopback) return null;
                using var response = await Http.GetAsync(url, HttpCompletionOption.ResponseHeadersRead, deadline.Token);
                if ((int)response.StatusCode is >= 300 and < 400 && response.Headers.Location is { } next)
                {
                    url = new Uri(url, next); continue;
                }
                var mime = response.Content.Headers.ContentType?.MediaType?.ToLowerInvariant();
                if (response.StatusCode != HttpStatusCode.OK || mime is not ("image/jpeg" or "image/png" or "image/webp" or "image/gif")) return null;
                await response.Content.LoadIntoBufferAsync(10 << 20, deadline.Token);
                var bytes = await response.Content.ReadAsByteArrayAsync(deadline.Token);
                return bytes.Length > 0 ? (bytes, mime) : null;
            }
        }
        catch (Exception e) when (e is HttpRequestException or UriFormatException or OperationCanceledException) { return null; }
        return null;
    }
    public static async Task<Dictionary<string, byte[]>> Convert(byte[] data, string mime, CancellationToken cancel)
    {
        Dictionary<string, byte[]> result = [];
        foreach (var (label, size, quality) in new[] { ("small", 128, 76), ("medium", 640, 82), ("large", 1280, 86) })
        {
            var start = new ProcessStartInfo("convert") { UseShellExecute = false, RedirectStandardInput = true, RedirectStandardOutput = true, RedirectStandardError = true };
            foreach (var arg in new[] { mime.Split('/')[1] + ":-[0]", "-auto-orient", "-strip", "-resize", $"{size}x{size}>", "-quality", quality.ToString(), "webp:-" }) start.ArgumentList.Add(arg);
            using var proc = Process.Start(start) ?? throw Reject(503);
            using var deadline = CancellationTokenSource.CreateLinkedTokenSource(cancel);
            deadline.CancelAfter(TimeSpan.FromSeconds(12));
            using var buffer = new MemoryStream();
            try
            {
                var output = proc.StandardOutput.BaseStream.CopyToAsync(buffer, deadline.Token);
                var error = proc.StandardError.BaseStream.CopyToAsync(Stream.Null, deadline.Token);
                await proc.StandardInput.BaseStream.WriteAsync(data, deadline.Token);
                proc.StandardInput.Close();
                await Task.WhenAll(output, error, proc.WaitForExitAsync(deadline.Token));
                if (proc.ExitCode != 0 || buffer.Length == 0) throw Reject(503);
                result[label] = buffer.ToArray();
            }
            finally { if (!proc.HasExited) proc.Kill(true); }
        }
        return result;
    }
}
