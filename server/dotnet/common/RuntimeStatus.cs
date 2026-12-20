using System.Net.Http.Json;
using System.Text.RegularExpressions;
using Microsoft.Extensions.Hosting;
using Microsoft.Extensions.Logging;
namespace MyScoutee;

sealed class RuntimeStatus(Store store, IHostApplicationLifetime lifetime, ILogger<RuntimeStatus> log) : BackgroundService
{
    static string Setting(string key, string fallback = "") => Env("MYSCOUTEE_RUNTIME_STATUS_" + key, fallback).Trim();
    readonly string instance = Guid.NewGuid().ToString();
    readonly string service = Setting("SERVICE", "profilemanagement");
    readonly Uri receiver = new(Setting("URL"));
    public static async Task<bool> Healthy(Store store, CancellationToken cancel)
    {
        try
        {
            await store.Real.RunCommandAsync<Doc>(new Doc("ping", 1), cancellationToken: cancel);
            await store.Redis.GetDatabase().PingAsync().WaitAsync(cancel);
            return true;
        }
        catch { return false; }
    }
    async Task<bool> Send(HttpClient client, bool ready)
    {
        try
        {
            var token = Setting("TOKEN");
            if (token == "") token = (await File.ReadAllTextAsync(Setting("TOKEN_FILE"))).Trim();
            if (token.Length < 32) return false;
            using var request = new HttpRequestMessage(HttpMethod.Post, receiver) { Content = JsonContent.Create(new { instance, ready }) };
            request.Headers.Add("X-MyScoutee-Service", service);
            request.Headers.Authorization = new("Bearer", token);
            using var response = await client.SendAsync(request);
            return (int)response.StatusCode == 204;
        }
        catch (Exception e) when (e is IOException or UnauthorizedAccessException or HttpRequestException or TaskCanceledException or ArgumentException or FormatException) { return false; }
    }
    public override Task StartAsync(CancellationToken cancel)
    {
        if (receiver.Scheme is not ("http" or "https") || receiver.UserInfo != "" || receiver.Fragment != "" || !Regex.IsMatch(service, @"\A[a-zA-Z0-9_-]{1,64}\z")) throw new InvalidOperationException("Invalid runtime-status destination");
        return base.StartAsync(cancel);
    }
    protected override async Task ExecuteAsync(CancellationToken cancel)
    {
        using var client = new HttpClient(new SocketsHttpHandler { UseProxy = false, UseCookies = false, AllowAutoRedirect = false }) { Timeout = TimeSpan.FromSeconds(1) };
        try
        {
            var available = true;
            while (!cancel.IsCancellationRequested)
            {
                if (lifetime.ApplicationStarted.IsCancellationRequested)
                {
                    using var deadline = CancellationTokenSource.CreateLinkedTokenSource(cancel);
                    deadline.CancelAfter(TimeSpan.FromSeconds(3));
                    var ready = await Healthy(store, deadline.Token);
                    if (cancel.IsCancellationRequested) break;
                    var accepted = await Send(client, ready);
                    if (available != accepted) log.LogWarning("Runtime status accepted {Accepted}", accepted);
                    available = accepted;
                }
                await Task.Delay(lifetime.ApplicationStarted.IsCancellationRequested ? 5000 : 100, cancel);
            }
        }
        finally { await Send(client, false); }
    }
}
