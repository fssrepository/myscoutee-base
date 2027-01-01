using System.Collections.Concurrent;
using System.Net.WebSockets;
using System.Text;
using System.Text.Json;
using System.Text.RegularExpressions;
using Microsoft.AspNetCore.WebUtilities;
using Microsoft.Extensions.Hosting;
using StackExchange.Redis;
namespace MyScoutee;

public sealed class ChatRooms(Store store) : BackgroundService
{
    sealed record Client(WebSocket Socket, string User, bool Demo, string Chat, Call Call)
    {
        public long Since { get; } = DateTimeOffset.UtcNow.ToUnixTimeMilliseconds();
        readonly SemaphoreSlim sender = new(1, 1);
        public async Task Send(byte[] data)
        {
            using var timeout = new CancellationTokenSource(TimeSpan.FromSeconds(10));
            await sender.WaitAsync(timeout.Token);
            try
            {
                if (Socket.State == WebSocketState.Open)
                    await Socket.SendAsync(data.AsMemory(), WebSocketMessageType.Text, true, timeout.Token);
            }
            finally { sender.Release(); }
        }
    }
    readonly ConcurrentDictionary<WebSocket, Client> clients = new();
    readonly SemaphoreSlim wake = new(0, 1);
    static readonly HashSet<string> Origins = new(Env("WEBSOCKET_ALLOWED_ORIGIN_PATTERNS", Production ?
        "https://localhost,https://127.0.0.1,http://localhost:8080,http://127.0.0.1:8080" :
        "http://localhost,http://localhost:4200,https://localhost,https://localhost:4200").Split([',', ';', ' '], StringSplitOptions.RemoveEmptyEntries));
    static View SocketFrame(string kind, string id) => new() {
        { "type", kind }, { "chatId", id }, { "message", null }, { "read", null }, { "typing", null },
        { "error", null }, { "messageId", null }, { "clientId", null }
    };

    public static View? Frame(Doc e, string uid)
    {
        if (e.GetValue("recipientIds", BsonNull.Value) is Doc recipients && !recipients.Flag(uid)) return null;
        var kind = e.Text("type");
        var frame = SocketFrame(kind, e.Text("chatId"));
        if (kind is "read" or "typing")
        {
            var details = new View { { "userId", e.Text("senderId") }, { "userInitials", e.Text("senderInitials") }, { "userGender", e.Text("senderGender") } };
            if (kind == "read")
            {
                details["userImageUrl"] = e.Text("senderImageUrl");
                foreach (var k in new[] { "messageIds", "readAtIso", "unread" }) details[k] = e.Value(k);
            }
            else
            {
                details["userName"] = e.Text("senderName");
                details["typing"] = e.Flag("typing");
            }
            frame[kind] = details;
        }
        else if (e.Object("viewerMessages").GetValue(uid, BsonNull.Value) is Doc custom)
        {
            frame["message"] = BsonTypeMapper.MapToDotNetValue(custom);
        }
        else
        {
            var payload = e.Names.Where(k => k is not ("type" or "chatId" or "recipientIds" or "viewerMessages"))
                .ToDictionary(k => k, k => e.Value(k));
            payload["mine"] = e.Text("senderId") == uid;
            frame["message"] = payload;
        }
        return frame;
    }
    async Task Deliver(Client client, Doc e, bool call)
    {
        try
        {
            var bytes = call ? await client.Call.Frame(e) :
                Frame(e, client.User) is { } frame ? JsonSerializer.SerializeToUtf8Bytes(frame) : null;
            if (bytes != null) await client.Send(bytes);
        }
        catch (Exception error) when (error is BadHttpRequestException or MongoException or WebSocketException or OperationCanceledException)
        {
            if (clients.TryRemove(client.Socket, out _)) client.Socket.Abort();
        }
    }

    protected override async Task ExecuteAsync(CancellationToken cancel)
    {
        var redis = store.Redis.GetDatabase();
        while (!cancel.IsCancellationRequested)
        {
            await wake.WaitAsync(cancel);
            RedisValue cursor = clients.Values.Select(c => c.Since).DefaultIfEmpty().Min() + "-0";
            var positions = new[] { new StreamPosition(Messages.Stream, cursor), new StreamPosition(Call.Stream, cursor) };
            while (!clients.IsEmpty && !cancel.IsCancellationRequested)
            {
                try
                {
                    var batch = await redis.StreamReadAsync(positions, 100);
                    foreach (var stream in batch) foreach (var item in stream.Entries)
                    {
                        bool call = stream.Key == Call.Stream;
                        positions[call ? 1 : 0] = new StreamPosition(stream.Key, item.Id);
                        var mode = item["demo"].ToString();
                        if (mode is not ("true" or "false")) continue;
                        Doc e;
                        try
                        {
                            using var json = JsonDocument.Parse(item["payload"].ToString());
                            if (ReadValue(json.RootElement) is not Doc record) continue;
                            e = record;
                        }
                        catch (JsonException) { continue; }
                        catch (BadHttpRequestException) { continue; }
                        bool demo = mode == "true";
                        var room = e.Text("chatId");
                        await Task.WhenAll(clients.Values
                            .Where(c => c.Demo == demo && c.Chat == room && c.Socket.State == WebSocketState.Open)
                            .Select(c => Deliver(c, e, call)));
                    }
                    if (batch.All(b => b.Entries.Length == 0)) await Task.Delay(50, cancel);
                }
                catch (RedisException) { await Task.Delay(1000, cancel); }
            }
        }
    }

    public static async Task<View?> Receive(HttpContext ctx, Doc user, string id, Doc data)
    {
        var action = data.Text("type").ToLowerInvariant();
        if (action is "typing" or "read")
        {
            (var chat, var copies, _, user) = await Chats.ResolveRoom(ctx.Db(), user, id, false);
            if (action == "typing")
            {
                var name = user.Text("name") is { Length: > 0 } display ? display : user.Text("userId");
                await Messages.Publish(ctx, new View {
                    { "type", "typing" }, { "chatId", id }, { "senderId", user.Text("userId") }, { "senderName", name },
                    { "senderInitials", Chats.ChatInitials(user, name) }, { "senderGender", Messages.Gender(user.Text("gender")) },
                    { "typing", data.Flag("typing") }
                }, copies);
            }
            else
            {
                var ids = new BsonArray(ChatAccess.ProfileStrings(data, "messageIds").Distinct());
                if (ids.Count == 0) return null;
                var rows = await ctx.Db().Table("chatMessages").Find(new Doc { { "chatId", id }, { "id", new Doc("$in", ids) } }).ToListAsync();
                await Messages.Mark(ctx, user, chat, rows, false, copies: copies);
            }
            return null;
        }
        if (action is "" or "message")
        {
            if (data.Text("text") == "" && data.List("attachments").Count == 0) return null;
            action = "send";
        }
        else if (action == "send" || !Policy.ChatActions.ContainsKey(action)) return null;
        var saved = await Messages.Write(ctx, user, id, data, action, data.Text("messageId"), data.Text("clientId"));
        var ack = SocketFrame("ack", id);
        ack["message"] = saved;
        ack["messageId"] = saved["id"];
        ack["clientId"] = saved["clientId"];
        return ack;
    }
    public async Task Connect(HttpContext ctx)
    {
        if (ctx.Header("Origin") is { Length: > 0 } origin && !Origins.Contains(origin)) throw Reject(403);
        var query = ctx.Request.QueryString.ToString();
        if (Regex.IsMatch(query, @";|%(?![0-9A-Fa-f]{2})")) throw Reject(400);
        var id = QueryHelpers.ParseQuery(query.Replace("+", "%2B")).GetValueOrDefault("chatId").FirstOrDefault()?.Trim() ?? "";
        if (id == "") throw Reject(400);
        var profile = await Session.Identify(ctx);
        var (_, _, _, user) = await Chats.ResolveRoom(ctx.Db(), profile, id, false);
        if (!ctx.WebSockets.IsWebSocketRequest) throw Reject(426);
        using var ws = await ctx.WebSockets.AcceptWebSocketAsync();
        var call = new Call(ctx, user, id);
        var client = new Client(ws, user.Text("userId"), ctx.IsDemo(), id, call);
        clients[ws] = client;
        using var lifetime = CancellationTokenSource.CreateLinkedTokenSource(ctx.RequestAborted);
        var presence = ChatAlerts.Track(ctx, id, user.Text("userId"), lifetime.Token);
        if (wake.CurrentCount == 0) { try { wake.Release(); } catch (SemaphoreFullException) { } }
        try
        {
            var buffer = new byte[65536];
            while (ws.State == WebSocketState.Open)
            {
                int length = 0;
                ValueWebSocketReceiveResult result;
                do
                {
                    if (length == buffer.Length)
                    {
                        await ws.CloseOutputAsync(WebSocketCloseStatus.MessageTooBig, null, ctx.RequestAborted);
                        return;
                    }
                    result = await ws.ReceiveAsync(buffer.AsMemory(length), ctx.RequestAborted);
                    if (result.MessageType == WebSocketMessageType.Binary)
                    {
                        await ws.CloseOutputAsync(WebSocketCloseStatus.InvalidMessageType, null, ctx.RequestAborted);
                        return;
                    }
                    if (result.MessageType == WebSocketMessageType.Close)
                    {
                        await ws.CloseOutputAsync(WebSocketCloseStatus.NormalClosure, null, ctx.RequestAborted);
                        return;
                    }
                    length += result.Count;
                } while (!result.EndOfMessage);
                Doc? data = null;
                try
                {
                    using var doc = JsonDocument.Parse(buffer.AsMemory(0, length));
                    data = ReadValue(doc.RootElement) as Doc ?? throw Reject(400);
                    if (data.Text("type").Equals("call", StringComparison.OrdinalIgnoreCase))
                    {
                        if (!await call.Receive(data.Object("call"))) await client.Send(JsonSerializer.SerializeToUtf8Bytes(new { type = "call", kind = "error", chatId = id, error = await Catalog.Message(ctx, "chat.call.error.signaling") }));
                    }
                    else if (await Receive(ctx, profile, id, data) is { } ack)
                        await client.Send(JsonSerializer.SerializeToUtf8Bytes(ack));
                }
                catch (Exception e) when (e is JsonException or FormatException or BadHttpRequestException or MongoException)
                {
                    var error = SocketFrame("error", id);
                    error["error"] = await Catalog.Message(ctx, "chat.send.failed");
                    var key = data.Text("messageId");
                    var clientId = data.Text("clientId");
                    if (key.Length > 0) error["messageId"] = key;
                    if (clientId.Length > 0) error["clientId"] = clientId;
                    await client.Send(JsonSerializer.SerializeToUtf8Bytes(error));
                }
            }
        }
        catch (WebSocketException) { }
        catch (OperationCanceledException) { ws.Abort(); }
        finally
        {
            lifetime.Cancel();
            clients.TryRemove(ws, out _);
            try { await call.Close(); } catch (RedisException) { }
            await presence;
        }
    }
}
public static class Sockets
{
    public static void MapSocket(this WebApplication app) => app.MapGet(Chats.Root + "/ws", (HttpContext ctx, ChatRooms rooms) => rooms.Connect(ctx));
}
