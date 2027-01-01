using System.Net.Sockets;

using System.Security.Cryptography;
using System.Text.Json;
using System.Text.RegularExpressions;
using System.Buffers.Binary;
using StackExchange.Redis;
namespace MyScoutee;

sealed class Call(HttpContext ctx, Doc user, string chatId)
{
    public const string Stream = "activities:chat:calls";
    static readonly Lazy<string> Lua = new(() => File.ReadAllText(Path.Combine(AppContext.BaseDirectory, "../../resources/chat/call.lua")));
    readonly string session = Guid.NewGuid().ToString();
    long minute;
    int count;
    bool joined;
    volatile bool closed;
    static readonly object ProbeLock = new();
    static Task<bool>? probe;
    static long deadline;
    static async Task<bool> Probe()
    {
        using var udp = new UdpClient();
        using var timeout = new CancellationTokenSource(800);
        try
        {
            var request = Convert.FromHexString("000100002112a442000000000000000000000000");
            RandomNumberGenerator.Fill(request.AsSpan(8));
            await udp.Client.ConnectAsync(Env("CHAT_CALL_STUN_HEALTH_HOST", "stun"), 3478, timeout.Token);
            await udp.Client.SendAsync(request, SocketFlags.None, timeout.Token);
            var result = (await udp.ReceiveAsync(timeout.Token)).Buffer;
            return BindingResponse(request, result);
        }
        catch (Exception e) when (e is OperationCanceledException or SocketException) { return false; }
    }
    static bool BindingResponse(byte[] request, byte[] result) =>
        result.Length >= 20 && BinaryPrimitives.ReadUInt16BigEndian(result) == 257 &&
        BinaryPrimitives.ReadUInt16BigEndian(result.AsSpan(2)) <= result.Length - 20 &&
        result.AsSpan(4, 16).SequenceEqual(request.AsSpan(4));

    static Task<bool> Available()
    {
        lock (ProbeLock)
        {
            if (probe == null || Environment.TickCount64 >= deadline)
            {
                deadline = Environment.TickCount64 + 5000;
                probe = Probe();
            }
            return probe;
        }
    }
    async Task<bool> Dispatch(Doc request)
    {
        var uid = user.Text("userId");
        var demo = ctx.IsDemo() ? "true" : "false";
        var moderator = Chats.IsChatAdmin(user);
        var result = await ctx.Databases().Redis.GetDatabase().ScriptEvaluateAsync(Lua.Value, new RedisKey[] { "call:" + demo + ":" + chatId, Stream }, new RedisValue[] { demo, chatId, session, uid, moderator ? "true" : "false", request.ToJson() });
        return (int)result == 1;
    }
    public async Task<bool> Receive(Doc data)
    {
        var current = DateTimeOffset.UtcNow.ToUnixTimeSeconds() / 60;
        if (current != minute) { minute = current; count = 0; }
        var action = data.Text("action");
        if (closed || ++count > 512 || action == "disconnect") return false;
        await Chats.Require(ctx.Db(), user, chatId);
        if (action is "configuration" or "join")
        {
            var urls = Env("CHAT_CALL_STUN_URLS").Split(',', StringSplitOptions.RemoveEmptyEntries | StringSplitOptions.TrimEntries);
            bool standard = urls.Length == 0;
            if (standard)
            {
                var host = ctx.Request.Host.Host;
                if (string.IsNullOrEmpty(host) || host == "[]") return false;
                urls = ["stun:" + host + ":" + Env("CHAT_CALL_STUN_PORT", "3478")];
            }
            if (urls.Any(url => !Regex.IsMatch(url, @"^stuns?:[A-Za-z0-9.\[\]:-]+$"))) return false;
            var nodes = urls.Select((url, i) => new Doc { { "id", "owned-" + i }, { "label", standard ? "MyScoutee" : url }, { "urls", new BsonArray { url } } }).ToArray();
            var up = await Available();
            if (action == "configuration") data = new Doc { { "action", action }, { "available", up }, { "nodes", new BsonArray(nodes) } };
            else if (!up || !nodes.Any(n => n.Text("id") == data.Text("nodeId"))) return false;
        }
        var ok = await Dispatch(data);
        if (ok && action is "join" or "leave") joined = action == "join";
        return ok;
    }
    public async Task Close()
    {
        if (closed) return;
        closed = true;
        if (joined) await Dispatch(new Doc("action", "disconnect"));
    }
    public async Task<byte[]?> Frame(Doc packet)
    {
        if (closed || packet.Text("except") == session || packet.Contains("targets") && !packet.Object("targets").Flag(session)) return null;
        await Chats.Require(ctx.Db(), user, chatId);
        var frame = packet.Object("frame");
        var row = frame.Names.ToDictionary(k => k, k => frame.Value(k));
        if (frame.Text("kind") == "roster") row["selfSessionId"] = session;
        return JsonSerializer.SerializeToUtf8Bytes(row);
    }
}
