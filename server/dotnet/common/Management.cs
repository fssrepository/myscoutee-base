using System.Collections.Concurrent;
using System.Diagnostics;
using System.Globalization;
using System.Text;
namespace MyScoutee;

public static class Management
{
    static readonly int[] Limits = [1, 2, 5, 10, 20, 30, 50, 75, 100, 150, 200, 300, 500, 750, 1000, 2000, 5000, 10000, 30000];
    sealed class Histogram
    {
        public readonly long[] Buckets = new long[Limits.Length + 1];
        public long Ticks;
    }
    static string Render(ConcurrentDictionary<int, Histogram> histograms)
    {
        var sb = new StringBuilder("# TYPE http_server_requests_seconds histogram\n");
        foreach (var (status, row) in histograms)
        {
            long count = 0;
            var label = "status=\"" + status + "\"";
            for (int i = 0; i < row.Buckets.Length; i++)
            {
                count += Interlocked.Read(ref row.Buckets[i]);
                var upper = i == Limits.Length ? "+Inf" : (Limits[i] / 1000.0).ToString(CultureInfo.InvariantCulture);
                sb.AppendLine($"http_server_requests_seconds_bucket{{{label},le=\"{upper}\"}} {count}");
            }
            sb.AppendLine($"http_server_requests_seconds_count{{{label}}} {count}");
            var seconds = TimeSpan.FromTicks(Interlocked.Read(ref row.Ticks)).TotalSeconds;
            sb.AppendLine($"http_server_requests_seconds_sum{{{label}}} " + seconds.ToString(CultureInfo.InvariantCulture));
        }
        return sb.ToString();
    }
    public static void UseManagement(this WebApplication app)
    {
        var histograms = new ConcurrentDictionary<int, Histogram>();
        var port = int.Parse(Env("MANAGEMENT_SERVER_PORT", "8081"), CultureInfo.InvariantCulture);
        app.Use(async (ctx, next) =>
        {
            if (ctx.Connection.LocalPort == port)
            {
                if (ctx.Request.Path == "/health" && HttpMethods.IsGet(ctx.Request.Method)) await next(ctx);
                else if (ctx.Request.Path == "/metrics" && HttpMethods.IsGet(ctx.Request.Method))
                {
                    ctx.Response.ContentType = "text/plain; version=0.0.4; charset=utf-8";
                    await ctx.Response.WriteAsync(Render(histograms));
                }
                else ctx.Response.StatusCode = 404;
                return;
            }
            var begin = Stopwatch.GetTimestamp();
            ctx.Response.OnStarting(() =>
            {
                var elapsed = Stopwatch.GetElapsedTime(begin);
                var row = histograms.GetOrAdd(ctx.Response.StatusCode, static _ => new Histogram());
                int i = 0;
                while (i < Limits.Length && elapsed.TotalMilliseconds > Limits[i]) i++;
                Interlocked.Increment(ref row.Buckets[i]);
                Interlocked.Add(ref row.Ticks, elapsed.Ticks);
                return Task.CompletedTask;
            });
            await next(ctx);
        });
    }
}
