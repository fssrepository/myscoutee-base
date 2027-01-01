using System;
using System.Collections.Generic;
using System.Net.WebSockets;
using System.Text;
using System.Text.Json;
using System.Threading;
using System.Threading.Tasks;
using Microsoft.AspNetCore.Http;
using Microsoft.AspNetCore.Http.Features;
using Microsoft.Extensions.DependencyInjection;
using Microsoft.VisualStudio.TestTools.UnitTesting;
using MongoDB.Bson;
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
        public override void Abort() => status = WebSocketCloseStatus.EndpointUnavailable;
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
            if (Input.Count == 0) return Task.FromResult(new WebSocketReceiveResult(0, WebSocketMessageType.Close, true));
            var (bytes, type, end) = Input.Dequeue();
            bytes.CopyTo(buffer.AsSpan());
            return Task.FromResult(new WebSocketReceiveResult(bytes.Length, type, end));
        }
        public override Task SendAsync(ArraySegment<byte> bytes, WebSocketMessageType type, bool end, CancellationToken token)
        {
            Assert.AreEqual(WebSocketMessageType.Text, type);
            Assert.IsTrue(end);
            Sent.Add(JsonSerializer.Deserialize<JsonElement>(bytes.AsSpan()));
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
        ctx.Request.Headers.Remove("Origin");
        ws.IsWebSocketRequest = false;
        await Reject(400);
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
