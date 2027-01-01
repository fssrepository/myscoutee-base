using System;
using System.Collections.Generic;
using System.Net;
using System.Net.Sockets;
using System.Reflection;
using System.Threading;
using System.Text.Json;
using System.Threading.Tasks;
using Microsoft.AspNetCore.Http;
using Microsoft.VisualStudio.TestTools.UnitTesting;
using MongoDB.Driver;
using Doc = MongoDB.Bson.BsonDocument;

namespace MyScoutee.Tests;

[TestClass]
public sealed class ChatCallTest
{
    static readonly Type CallType = typeof(ChatRooms).Assembly.GetType("MyScoutee.Call", true);

    [TestMethod]
    public void BindingResponseRequiresTheCorrectLengthTypeAndTransaction()
    {
        var valid = CallType.GetMethod("BindingResponse", BindingFlags.Static | BindingFlags.NonPublic)
            .CreateDelegate<Func<byte[], byte[], bool>>();
        var request = new byte[20];
        var reply = new byte[20];
        Assert.IsFalse(valid(request, reply[..19]));
        Assert.IsFalse(valid(request, reply));
        reply[0] = reply[1] = 1;
        reply[3] = 4;
        Assert.IsFalse(valid(request, reply));
        reply[3] = 0;
        reply[19] = 1;
        Assert.IsFalse(valid(request, reply));
        reply[19] = 0;
        Assert.IsTrue(valid(request, reply));
    }

    [TestMethod]
    [DoNotParallelize]
    public async Task DiscoveryChecksTheConfiguredHostAndNodeBeforeDispatch()
    {
        var rooms = new MongoRead.Script("chats") { Rows = [new Doc("id", "room").Add("ownerUserId", "viewer")] };
        var sent = new List<Doc>();
        using var services = ChatStreamTest.RecordingRedis([], calls: sent);
        var ctx = new DefaultHttpContext { RequestServices = services };
        ctx.Items[typeof(Clients)] = rooms.Database();
        var call = Activator.CreateInstance(CallType, ctx, new Doc("userId", "viewer"), "room");
        var receive = CallType.GetMethod("Receive").CreateDelegate<Func<Doc, Task<bool>>>(call);
        var close = CallType.GetMethod("Close").CreateDelegate<Func<Task>>(call);
        var probe = CallType.GetField("probe", BindingFlags.Static | BindingFlags.NonPublic);
        var deadline = CallType.GetField("deadline", BindingFlags.Static | BindingFlags.NonPublic);
        var oldProbe = probe.GetValue(null);
        var oldDeadline = deadline.GetValue(null);
        const string urls = "CHAT_CALL_STUN_URLS", port = "CHAT_CALL_STUN_PORT";
        var oldUrls = Environment.GetEnvironmentVariable(urls);
        var oldPort = Environment.GetEnvironmentVariable(port);
        var config = new Doc("action", "configuration");
        try
        {
            deadline.SetValue(null, long.MaxValue);
            probe.SetValue(null, Task.FromResult(false));
            Environment.SetEnvironmentVariable(urls, null);
            Environment.SetEnvironmentVariable(port, "3479");
            foreach (var host in new[] { "", ":443", "[]:8080", "bad/path" })
            {
                ctx.Request.Host = new HostString(host);
                Assert.IsFalse(await receive(config), host);
            }
            Assert.AreEqual(0, sent.Count);
            ctx.Request.Host = new HostString("[::1]:8080");
            Assert.IsTrue(await receive(config));
            Assert.AreEqual("stun:[::1]:3479", sent[^1]["nodes"][0]["urls"][0].AsString);
            Assert.IsFalse(sent[^1].Flag("available"));
            var join = new Doc("action", "join").Add("nodeId", "owned-1");
            Assert.IsFalse(await receive(join));
            Environment.SetEnvironmentVariable(urls, "stun:first,https://invalid");
            Assert.IsFalse(await receive(config));
            Environment.SetEnvironmentVariable(urls, "stun:first, ,stuns:second");
            probe.SetValue(null, Task.FromResult(true));
            Assert.IsTrue(await receive(config));
            Assert.AreEqual("owned-1", sent[^1]["nodes"][1]["id"].AsString);
            Assert.IsFalse(await receive(new Doc("action", "join").Add("nodeId", "unknown")));
            Assert.IsTrue(await receive(join));
            await close();
            Assert.AreEqual("disconnect", sent[^1].Text("action"));
            var end = sent.Count;
            await close();
            Assert.IsFalse(await receive(new Doc("action", "signal")));
            var frame = CallType.GetMethod("Frame").CreateDelegate<Func<Doc, Task<byte[]>>>(call);
            Assert.IsNull(await frame(new Doc("frame", new Doc("kind", "signal"))));
            Assert.AreEqual(end, sent.Count);

            var next = Activator.CreateInstance(CallType, ctx, new Doc("userId", "viewer"), "room");
            receive = CallType.GetMethod("Receive").CreateDelegate<Func<Doc, Task<bool>>>(next);
            Assert.IsFalse(await receive(new Doc("action", "disconnect")));
            Assert.IsTrue(await receive(join));
            Assert.IsTrue(await receive(new Doc("action", "leave")));
            await CallType.GetMethod("Close").CreateDelegate<Func<Task>>(next)();
            Assert.AreEqual("leave", sent[^1].Text("action"));
        }
        finally
        {
            probe.SetValue(null, oldProbe);
            deadline.SetValue(null, oldDeadline);
            Environment.SetEnvironmentVariable(urls, oldUrls);
            Environment.SetEnvironmentVariable(port, oldPort);
        }
    }

    [TestMethod]
    [DoNotParallelize]
    public async Task ProbeUsesTheMockBindingReplyAndExpiresItsCache()
    {
        const string host = "CHAT_CALL_STUN_HEALTH_HOST";
        var oldHost = Environment.GetEnvironmentVariable(host);
        var probe = CallType.GetField("probe", BindingFlags.Static | BindingFlags.NonPublic);
        var deadline = CallType.GetField("deadline", BindingFlags.Static | BindingFlags.NonPublic);
        var available = CallType.GetMethod("Available", BindingFlags.Static | BindingFlags.NonPublic)
            .CreateDelegate<Func<Task<bool>>>();
        var oldProbe = probe.GetValue(null);
        var oldDeadline = deadline.GetValue(null);
        using var mock = new UdpClient(new IPEndPoint(IPAddress.Loopback, 3478));
        using var cancel = new CancellationTokenSource(TimeSpan.FromSeconds(3));
        try
        {
            Environment.SetEnvironmentVariable(host, "127.0.0.1");
            probe.SetValue(null, null);
            var active = available();
            var request = await mock.ReceiveAsync(cancel.Token);
            Assert.AreEqual(20, request.Buffer.Length);
            Assert.AreEqual(1, (int)request.Buffer[1]);
            request.Buffer[0] = 1;
            await mock.SendAsync(request.Buffer, request.RemoteEndPoint, cancel.Token);
            Assert.IsTrue(await active);
            Assert.AreSame(active, available());
            deadline.SetValue(null, 0L);
            var expired = available();
            await mock.ReceiveAsync(cancel.Token);
            Assert.IsFalse(await expired);
        }
        finally
        {
            probe.SetValue(null, oldProbe);
            deadline.SetValue(null, oldDeadline);
            Environment.SetEnvironmentVariable(host, oldHost);
        }
    }

    [TestMethod]
    public async Task RejectedDemoTransitionDoesNotRequireADisconnect()
    {
        var rooms = new MongoRead.Script("chats") { Rows = [new Doc("id", "room").Add("ownerUserId", "viewer")] };
        var sent = new List<Doc>();
        using var services = ChatStreamTest.RecordingRedis([], calls: sent, acceptCall: (key, moderator) =>
        {
            Assert.AreEqual("call:true:room", key);
            Assert.AreEqual("true", moderator);
            return false;
        });
        var ctx = new DefaultHttpContext { RequestServices = services };
        ctx.Items[typeof(Clients)] = rooms.Database();
        ctx.Request.Headers["X-App-Session-Kind"] = "demo";
        var call = Activator.CreateInstance(CallType, ctx, new Doc("userId", "viewer").Add("hostTier", "admin"), "room");
        var receive = CallType.GetMethod("Receive").CreateDelegate<Func<Doc, Task<bool>>>(call);
        Assert.IsFalse(await receive(new Doc("action", "signal")));
        Assert.AreEqual(1, sent.Count);
        await CallType.GetMethod("Close").CreateDelegate<Func<Task>>(call)();
        Assert.AreEqual(1, sent.Count);
    }

    [TestMethod]
    public async Task OnlyTargetedSessionsWithCurrentRoomAccessReceiveCallFrames()
    {
        var rooms = new MongoRead.Script("chats") { Rows = [new Doc("id", "room").Add("ownerUserId", "viewer")] };
        var ctx = new DefaultHttpContext();
        ctx.Items[typeof(Clients)] = rooms.Database();
        var type = CallType;
        var call = Activator.CreateInstance(type, ctx, new Doc("userId", "viewer"), "room");
        var method = type.GetMethod("Frame");
        Task<byte[]> Frame(Doc packet) => (Task<byte[]>)method.Invoke(call, [packet]);
        Assert.IsNull(await Frame(new Doc("targets", new Doc("other", true))));
        Assert.AreEqual(0, rooms.Finds);
        var roster = new Doc("frame", new Doc("kind", "roster"));
        var result = JsonSerializer.Deserialize<JsonElement>(await Frame(roster));
        var session = result.GetProperty("selfSessionId").GetString();
        Assert.IsFalse(string.IsNullOrEmpty(session));
        Assert.IsFalse(roster["frame"].AsBsonDocument.Contains("selfSessionId"));
        Assert.IsNull(await Frame(new Doc("except", session)));
        var signal = new Doc("targets", new Doc(session, true)).Add("frame", new Doc("kind", "signal"));
        Assert.AreEqual("signal", JsonSerializer.Deserialize<JsonElement>(await Frame(signal)).GetProperty("kind").GetString());
        rooms.Rows = [];
        var denied = await Assert.ThrowsAsync<BadHttpRequestException>(() => Frame(signal));
        Assert.AreEqual(404, denied.StatusCode);
        rooms.Failure = "find";
        await Assert.ThrowsAsync<MongoException>(() => Frame(signal));
    }
}
