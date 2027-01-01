using System;
using System.Collections.Generic;
using System.Net.WebSockets;
using System.Text;
using System.Text.Json;
using System.Threading;
using System.Threading.Tasks;
using Microsoft.AspNetCore.Builder;
using Microsoft.AspNetCore.Http;
using Microsoft.AspNetCore.Http.Features;
using Microsoft.Extensions.DependencyInjection;
using Microsoft.VisualStudio.TestTools.UnitTesting;
using MongoDB.Bson;
using StackExchange.Redis;
using Doc = MongoDB.Bson.BsonDocument;

namespace MyScoutee.Tests;

[TestClass]
public sealed class ChatSocketTest
{
    sealed class Socket : WebSocket, IHttpWebSocketFeature
    {
        public readonly Queue<(byte[] bytes, WebSocketMessageType type, bool end)> Input = [];
        public readonly List<JsonElement> Sent = [];
        public bool Accepted;
        public Task<WebSocketReceiveResult> Pending;
        public readonly TaskCompletionSource Aborted = new(TaskCreationOptions.RunContinuationsAsynchronously);
        public bool FailSend;
        public TaskCompletionSource Delivered;
        public Func<CancellationToken, Task> SendOverride;
        public bool IsWebSocketRequest { get; set; } = true;
        public Task<WebSocket> AcceptAsync(WebSocketAcceptContext context)
        {
            Accepted = true;
            return Task.FromResult<WebSocket>(this);
        }
        public void Text(string text, bool end = true) => Input.Enqueue((Encoding.UTF8.GetBytes(text), WebSocketMessageType.Text, end));
        public override WebSocketState State => status.HasValue ? WebSocketState.Closed : WebSocketState.Open;
        WebSocketCloseStatus? status;
        public override WebSocketCloseStatus? CloseStatus => status;
        public override string CloseStatusDescription => null;
        public override string SubProtocol => null;
        public override void Abort()
        {
            status = WebSocketCloseStatus.EndpointUnavailable;
            Aborted.TrySetResult();
        }
        public override void Dispose() {}
        public override Task CloseAsync(WebSocketCloseStatus value, string reason, CancellationToken token) =>
            CloseOutputAsync(value, reason, token);
        public override Task CloseOutputAsync(WebSocketCloseStatus value, string reason, CancellationToken token)
        {
            status = value;
            return Task.CompletedTask;
        }
        public override Task<WebSocketReceiveResult> ReceiveAsync(ArraySegment<byte> buffer, CancellationToken token)
        {
            if (Input.Count == 0) return Pending ?? Task.FromResult(new WebSocketReceiveResult(0, WebSocketMessageType.Close, true));
            var (bytes, type, end) = Input.Dequeue();
            bytes.CopyTo(buffer.AsSpan());
            return Task.FromResult(new WebSocketReceiveResult(bytes.Length, type, end));
        }
        public override Task SendAsync(ArraySegment<byte> bytes, WebSocketMessageType type, bool end, CancellationToken token)
        {
            Assert.AreEqual(WebSocketMessageType.Text, type);
            Assert.IsTrue(end);
            if (FailSend) throw new WebSocketException();
            if (SendOverride != null) return SendOverride(token);
            Sent.Add(JsonSerializer.Deserialize<JsonElement>(bytes.AsSpan()));
            Delivered?.TrySetResult();
            return Task.CompletedTask;
        }
    }

    static DefaultHttpContext Context(Socket socket, MongoRead.Script rooms, IServiceProvider services)
    {
        var ctx = new DefaultHttpContext { RequestServices = services };
        ctx.Features.Set<IHttpWebSocketFeature>(socket);
        ctx.Items[typeof(Clients)] = rooms.Database();
        ctx.Items["DelegatedActor"] = new Doc("userId", "viewer");
        ctx.Request.QueryString = new QueryString("?chatId=%20room%20");
        return ctx;
    }

    // StackExchange.Redis exposes the entries publicly but keeps the result constructor internal.
    [System.Runtime.CompilerServices.UnsafeAccessor(System.Runtime.CompilerServices.UnsafeAccessorKind.Constructor)]
    static extern RedisStream Batch(RedisKey key, StreamEntry[] entries);

    static StreamEntry Entry(string id, string payload, string demo = "false")
    {
        var fields = new List<NameValueEntry>();
        if (payload != null) fields.Add(new NameValueEntry("payload", payload));
        if (demo != null) fields.Add(new NameValueEntry("demo", demo));
        return new StreamEntry(id, fields.ToArray());
    }

    [TestMethod]
    public async Task StreamResumesBothCursorsAfterInvalidRecordsAndDropsRevokedCalls()
    {
        const string message = """{"type":"message","chatId":"room","senderId":"viewer"}""";
        const string call = """{"chatId":"room","frame":{"kind":"roster"}}""";
        var rooms = new MongoRead.Script("chats") { Rows = [new Doc("id", "room").Add("ownerUserId", "viewer")] };
        using var limit = new CancellationTokenSource(TimeSpan.FromSeconds(6));
        var pending = new TaskCompletionSource<WebSocketReceiveResult>(TaskCreationOptions.RunContinuationsAsynchronously);
        var ws = new Socket { Pending = pending.Task };
        var reads = 0;
        StreamPosition[] resumed = null;
        RedisStream[] Read(StreamPosition[] positions)
        {
            switch (++reads)
            {
                case 1:
                    throw new RedisConnectionException(ConnectionFailureType.SocketFailure, CommandFlags.None, "offline", null, CommandStatus.Sent);
                case 2:
                    return [Batch(Messages.Stream, [])];
                case 3:
                    return [
                        Batch(Messages.Stream, [
                            Entry("1-0", message, null), Entry("2-0", message, "unknown"), Entry("3-0", message, "true"),
                            Entry("4-0", null), Entry("5-0", "{"), Entry("6-0", "null"), Entry("7-0", """{"n":1e999}"""),
                            Entry("8-0", """{"chatId":"elsewhere"}"""), Entry("9-0", """{"chatId":"room","recipientIds":{}}"""),
                            Entry("10-0", message)
                        ]),
                        Batch("activities:chat:calls", [
                            Entry("11-0", """{"chatId":"room","targets":{}}"""), Entry("12-0", call)
                        ])
                    ];
                case 4:
                    resumed = (StreamPosition[])positions.Clone();
                    rooms.Rows = [];
                    return [Batch("activities:chat:calls", [Entry("13-0", call)])];
                default:
                    return [];
            }
        }
        using var services = ChatStreamTest.RecordingRedis([], presence: [], read: Read);
        using var handler = new ChatRooms(services.GetRequiredService<Bootstrap.Store>());
        var connected = handler.Connect(Context(ws, rooms, services));
        await handler.StartAsync(limit.Token);
        try
        {
            await ws.Aborted.Task.WaitAsync(limit.Token);
            Assert.AreEqual(WebSocketCloseStatus.EndpointUnavailable, ws.CloseStatus);
            Assert.AreEqual(4, reads);
            Assert.AreEqual("10-0", resumed[0].Position.ToString());
            Assert.AreEqual("12-0", resumed[1].Position.ToString());
            Assert.AreEqual(2, ws.Sent.Count);
            Assert.IsTrue(ws.Sent[0].GetProperty("message").GetProperty("mine").GetBoolean());
            Assert.AreEqual("roster", ws.Sent[1].GetProperty("kind").GetString());
        }
        finally
        {
            pending.SetResult(new WebSocketReceiveResult(0, WebSocketMessageType.Close, true));
            await handler.StopAsync(CancellationToken.None);
            await connected;
        }
    }

    [TestMethod]
    public async Task CancellationDuringReadFinishesTheBatchWithoutAnotherRead()
    {
        var rooms = new MongoRead.Script("chats") { Rows = [new Doc("id", "room").Add("ownerUserId", "viewer")] };
        using var limit = new CancellationTokenSource(TimeSpan.FromSeconds(5));
        using var stopping = new CancellationTokenSource();
        var pending = new TaskCompletionSource<WebSocketReceiveResult>(TaskCreationOptions.RunContinuationsAsynchronously);
        var socket = new Socket { Pending = pending.Task };
        var reads = 0;
        RedisStream[] Read(StreamPosition[] positions)
        {
            reads++;
            stopping.Cancel();
            return [Batch(Messages.Stream, [Entry("1-0", """{"type":"message","chatId":"room"}""")])];
        }
        using var services = ChatStreamTest.RecordingRedis([], presence: [], read: Read);
        using var handler = new ChatRooms(services.GetRequiredService<Bootstrap.Store>());
        var active = handler.Connect(Context(socket, rooms, services));
        try
        {
            await handler.StartAsync(stopping.Token);
            await handler.ExecuteTask.WaitAsync(limit.Token);
            Assert.AreEqual(1, reads);
            Assert.AreEqual(1, socket.Sent.Count);
        }
        finally
        {
            pending.SetResult(new WebSocketReceiveResult(0, WebSocketMessageType.Close, true));
            await active;
        }
    }

    [TestMethod]
    public async Task SocketChangesRequireAMessageIdAndRawSendIsIgnored()
    {
        var ctx = Context(new Socket(), new MongoRead.Script("chats"), null);
        var user = new Doc("userId", "viewer");
        foreach (var action in new[] { "edit", "delete", "pin", "reaction", "attachments" })
        {
            var error = await Assert.ThrowsAsync<BadHttpRequestException>(() =>
                ChatRooms.Receive(ctx, user, "room", new Doc("type", action)));
            Assert.AreEqual(400, error.StatusCode);
        }
        foreach (var action in new[] { "send", "unknown" })
            Assert.IsNull(await ChatRooms.Receive(ctx, user, "room", new Doc("type", action).Add("text", "raw")));
    }

    [TestMethod]
    public async Task StreamContinuesAfterASocketFailsToSend()
    {
        var rooms = new MongoRead.Script("chats") { Rows = [new Doc("id", "room").Add("ownerUserId", "viewer")] };
        using var limit = new CancellationTokenSource(TimeSpan.FromSeconds(5));
        var pending = new TaskCompletionSource<WebSocketReceiveResult>(TaskCreationOptions.RunContinuationsAsynchronously);
        var otherPending = new TaskCompletionSource<WebSocketReceiveResult>(TaskCreationOptions.RunContinuationsAsynchronously);
        var first = new Socket { Pending = pending.Task, FailSend = true };
        var second = new Socket { Pending = otherPending.Task };
        var delivered = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        var slow = new Socket { Pending = pending.Task, SendOverride = async token =>
        {
            Assert.IsTrue(token.CanBeCanceled);
            await delivered.Task.WaitAsync(limit.Token);
            throw new OperationCanceledException(token);
        } };
        second.Delivered = delivered;
        var drained = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        var reads = 0;
        RedisStream[] Read(StreamPosition[] positions)
        {
            if (++reads == 1) return [Batch(Messages.Stream, [
                Entry("1-0", """{"type":"message","chatId":"room"}"""),
                Entry("2-0", """{"type":"message","chatId":"room"}""")
            ])];
            drained.TrySetResult();
            return [];
        }
        using var services = ChatStreamTest.RecordingRedis([], presence: [], read: Read);
        using var handler = new ChatRooms(services.GetRequiredService<Bootstrap.Store>());
        var a = handler.Connect(Context(first, rooms, services));
        var b = handler.Connect(Context(second, rooms, services));
        var c = handler.Connect(Context(slow, rooms, services));
        await handler.StartAsync(limit.Token);
        try
        {
            await drained.Task.WaitAsync(limit.Token);
            Assert.IsTrue(delivered.Task.IsCompletedSuccessfully);
            Assert.IsTrue(first.Aborted.Task.IsCompletedSuccessfully);
            Assert.IsTrue(slow.Aborted.Task.IsCompletedSuccessfully);
            Assert.IsFalse(second.Aborted.Task.IsCompleted);
            Assert.AreEqual(0, first.Sent.Count);
            Assert.AreEqual(2, second.Sent.Count);
        }
        finally
        {
            await handler.StopAsync(CancellationToken.None);
            pending.SetResult(new WebSocketReceiveResult(0, WebSocketMessageType.Close, true));
            await Task.WhenAll(a, c);
            otherPending.SetResult(new WebSocketReceiveResult(0, WebSocketMessageType.Close, true));
            await b;
        }
    }

    [TestMethod]
    public async Task PresenceKeepsAnotherLiveSocketAndPreservesColonsInUserIds()
    {
        var presence = new List<string[]>();
        using var services = ChatStreamTest.RecordingRedis([], presence: presence);
        var ctx = Context(new Socket(), new MongoRead.Script("chats"), services);
        ctx.Request.Headers["X-App-Session-Kind"] = "demo";
        var method = typeof(ChatAlerts).GetMethod("Presence", System.Reflection.BindingFlags.NonPublic | System.Reflection.BindingFlags.Static);
        Task<string[]> Run(string action, params string[] args) =>
            (Task<string[]>)method.Invoke(null, new object[] { ctx, "room", action, args });
        var first = Guid.NewGuid().ToString();
        var second = Guid.NewGuid().ToString();
        await Run("join", "u:b", first);
        await Run("join", "u:b", second);
        await Run("leave", "u:b", first);
        CollectionAssert.AreEqual(new[] { "a", "c" }, await Run("offline", "a", "u:b", "c"));
        await Run("leave", "u:b", second);
        CollectionAssert.AreEqual(new[] { "u:b" }, await Run("offline", "u:b"));
    }

    [TestMethod]
    public async Task DeniedHandshakesDoNotOpenTheSocketOrPublishPresence()
    {
        var presence = new List<string[]>();
        using var services = ChatStreamTest.RecordingRedis([], presence: presence);
        using var handler = new ChatRooms(services.GetRequiredService<Bootstrap.Store>());
        var rooms = new MongoRead.Script("chats");
        var ws = new Socket();
        var ctx = Context(ws, rooms, services);
        async Task Reject(int status)
        {
            var error = await Assert.ThrowsAsync<BadHttpRequestException>(() => handler.Connect(ctx));
            Assert.AreEqual(status, error.StatusCode);
        }
        ctx.Request.Headers.Origin = "https://other.invalid";
        await Reject(403);
        if (string.IsNullOrEmpty(Environment.GetEnvironmentVariable("WEBSOCKET_ALLOWED_ORIGIN_PATTERNS")))
        {
            var prod = Environment.GetEnvironmentVariable("SPRING_PROFILES_ACTIVE") == "prod";
            ctx.Request.Headers.Origin = "http://localhost:" + (prod ? "4200" : "8080");
            await Reject(403);
            ctx.Request.Headers.Origin = "http://localhost:" + (prod ? "8080" : "4200");
            await Reject(404);
        }
        ctx.Request.Headers.Remove("Origin");
        ws.IsWebSocketRequest = false;
        await Reject(404);
        rooms.Rows = [new Doc("id", "room").Add("ownerUserId", "viewer")];
        await Reject(426);
        rooms.Rows.Clear();
        ws.IsWebSocketRequest = true;
        ctx.Request.QueryString = new QueryString("?chatId=event%3Aone+two&chatId=other");
        await Reject(404);
        Assert.AreEqual("event:one+two", rooms.Filter["id"].AsString);
        foreach (var query in new[] { "?chatId=%20", "?chatId=%zz", "?chatId=room&bad=%", "?chatId=x;y" })
        {
            ctx.Request.QueryString = new QueryString(query);
            await Reject(400);
        }
        ctx.Request.QueryString = QueryString.Empty;
        await Reject(400);
        Assert.IsFalse(ws.Accepted);
        Assert.AreEqual(0, presence.Count);
    }

    [TestMethod]
    public async Task MappedSocketReleasesPresenceOnClosedAndBrokenTransports()
    {
        var rooms = new MongoRead.Script("chats") { Rows = [new Doc("id", "room").Add("ownerUserId", "viewer")] };
        var presence = new List<string[]>();
        using var services = ChatStreamTest.RecordingRedis([], presence: presence);
        using var handler = new ChatRooms(services.GetRequiredService<Bootstrap.Store>());
        var builder = WebApplication.CreateSlimBuilder();
        builder.Services.AddSingleton(handler);
        builder.Services.AddSingleton(services.GetRequiredService<Bootstrap.Store>());
        await using var app = builder.Build();
        app.MapSocket();
        foreach (var closed in new[] { true, false })
        {
            var ws = new Socket();
            if (closed) ws.Abort();
            else ws.Pending = Task.FromException<WebSocketReceiveResult>(new WebSocketException());
            await rooms.Get(app, "/activities/chats/ws", "?chatId=room", new Doc("userId", "viewer"),
                ctx => ctx.Features.Set<IHttpWebSocketFeature>(ws));
            Assert.IsTrue(ws.Accepted);
            Assert.AreEqual(0, ws.Sent.Count);
            Assert.AreEqual(2, presence.Count);
            CollectionAssert.AreEqual(new[] { "join", "viewer", presence[1][2] }, presence[0]);
            presence.Clear();
        }
    }

    [TestMethod]
    public async Task UnexpectedReceiveErrorsPropagateAfterReleasingPresence()
    {
        var rooms = new MongoRead.Script("chats") { Rows = [new Doc("id", "room").Add("ownerUserId", "viewer")] };
        var presence = new List<string[]>();
        using var services = ChatStreamTest.RecordingRedis([], presence: presence);
        using var handler = new ChatRooms(services.GetRequiredService<Bootstrap.Store>());
        var error = new InvalidOperationException("receive failed");
        var ws = new Socket { Pending = Task.FromException<WebSocketReceiveResult>(error) };
        Assert.AreSame(error, await Assert.ThrowsAsync<InvalidOperationException>(() => handler.Connect(Context(ws, rooms, services))));
        Assert.AreEqual(2, presence.Count);
        CollectionAssert.AreEqual(new[] { "leave", "viewer", presence[0][2] }, presence[1]);
    }

    [TestMethod]
    public async Task CancelledReplyAbortsTheSocketAndReleasesPresence()
    {
        var rooms = new MongoRead.Script("chats") { Rows = [new Doc("id", "room").Add("ownerUserId", "viewer")] };
        var bundles = rooms.Related = new MongoRead.Script("i18n_bundles");
        bundles.Related = new MongoRead.Script("i18n_messages") {
            Rows = [new Doc("key", "chat.send.failed").Add("value", "failed")]
        };
        var presence = new List<string[]>();
        using var services = ChatStreamTest.RecordingRedis([], presence: presence);
        using var handler = new ChatRooms(services.GetRequiredService<Bootstrap.Store>());
        var ws = new Socket { SendOverride = token => throw new OperationCanceledException(token) };
        ws.Text("{");
        await handler.Connect(Context(ws, rooms, services));
        Assert.IsTrue(ws.Aborted.Task.IsCompletedSuccessfully);
        Assert.AreEqual(2, presence.Count);
        CollectionAssert.AreEqual(new[] { "leave", "viewer", presence[0][2] }, presence[1]);
    }

    [TestMethod]
    public async Task SocketRejectsBinaryAndOversizedMessagesAndReleasesPresence()
    {
        var rooms = new MongoRead.Script("chats") { Rows = [new Doc("id", "room").Add("ownerUserId", "viewer")] };
        var presence = new List<string[]>();
        using var services = ChatStreamTest.RecordingRedis([], presence: presence);
        using var handler = new ChatRooms(services.GetRequiredService<Bootstrap.Store>());
        foreach (var expected in new[] { WebSocketCloseStatus.InvalidMessageType, WebSocketCloseStatus.MessageTooBig })
        {
            var ws = new Socket();
            if (expected == WebSocketCloseStatus.MessageTooBig) ws.Text(new string('x', 65536), false);
            else ws.Input.Enqueue(([], WebSocketMessageType.Binary, true));
            await handler.Connect(Context(ws, rooms, services));
            Assert.AreEqual(expected, ws.CloseStatus);
            Assert.AreEqual(0, ws.Sent.Count);
            Assert.AreEqual(2, presence.Count);
            CollectionAssert.AreEqual(new[] { "join", "viewer", presence[1][2] }, presence[0]);
            CollectionAssert.AreEqual(new[] { "leave", "viewer", presence[0][2] }, presence[1]);
            presence.Clear();
        }
    }

    [TestMethod]
    public async Task AcknowledgesTheStoredEditWithoutLeakingIdentifiersToFollowingErrors()
    {
        var viewer = new Doc("userId", "viewer");
        var rooms = new MongoRead.Script("chats") { Rows = [new Doc("id", "room").Add("ownerUserId", "viewer")] };
        var users = rooms.Related = new MongoRead.Script("users") { Rows = [viewer] };
        var messages = users.Related = new MongoRead.Script("chatMessages") {
            Rows = [new Doc("id", "m").Add("chatId", "room").Add("senderAvatar", new Doc("id", "viewer"))
                .Add("clientId", "stored").Add("text", "hello")]
        };
        var policies = messages.Related = new MongoRead.Script("accessPolicyDefinitions") {
            Rows = [new Doc("permission", "chat.message.edit").Add("resourceType", "chat").Add("grants", new BsonArray())]
        };
        var bundles = policies.Related = new MongoRead.Script("i18n_bundles");
        bundles.Related = new MongoRead.Script("i18n_messages") {
            Rows = [new Doc("key", "chat.send.failed").Add("value", "failed"),
                    new Doc("key", "chat.call.error.signaling").Add("value", "call failed")]
        };
        var ws = new Socket();
        ws.Text("""{"type":"edit","messageId":" m ","clientId":" c "}""");
        ws.Text("{");
        ws.Text("[]");
        ws.Text("{}");
        ws.Text("""{"type":"call","call":{"action":"disconnect"}}""");
        ws.Text("""{"type":"edit","messageId":"m",""", false);
        ws.Text("\"text\":\"hello\"}");
        using var services = ChatStreamTest.RecordingRedis([], presence: []);
        using var handler = new ChatRooms(services.GetRequiredService<Bootstrap.Store>());
        await handler.Connect(Context(ws, rooms, services));
        Assert.AreEqual(WebSocketCloseStatus.NormalClosure, ws.CloseStatus);
        Assert.AreEqual(5, ws.Sent.Count);
        Assert.AreEqual("failed", ws.Sent[0].GetProperty("error").GetString());
        Assert.AreEqual("c", ws.Sent[0].GetProperty("clientId").GetString());
        Assert.AreEqual("m", ws.Sent[0].GetProperty("messageId").GetString());
        Assert.IsNull(ws.Sent[1].GetProperty("messageId").GetString());
        Assert.IsNull(ws.Sent[2].GetProperty("clientId").GetString());
        Assert.AreEqual("call failed", ws.Sent[3].GetProperty("error").GetString());
        Assert.AreEqual("ack", ws.Sent[4].GetProperty("type").GetString());
        Assert.AreEqual("stored", ws.Sent[4].GetProperty("clientId").GetString());
        Assert.AreEqual("m", ws.Sent[4].GetProperty("messageId").GetString());
    }
}
