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
using MongoDB.Bson;
using StackExchange.Redis;
using System.Linq;
using Doc = MongoDB.Bson.BsonDocument;

namespace MyScoutee.Tests;

[TestClass]
public sealed class ChatCallTest
{
    static readonly Type CallType = typeof(ChatRooms).Assembly.GetType("MyScoutee.Call", true);

    internal sealed class RoomStore
    {
        public string Demo = "false";
        public string State;
        public List<Doc> Events = [];
        public List<Doc> Frames = [];
        public Action Conflict;
        public int Reads;

        public Task<RedisValue> Get(string key)
        {
            Assert.AreEqual($"call:{Demo}:room", key);
            Reads++;
            return Task.FromResult((RedisValue)State);
        }

        public ITransaction Transaction()
        {
            var pending = new List<Doc>();
            var updated = State;
            var guarded = false;
            return MongoRead.Mock<ITransaction>((operation, args) =>
            {
                switch (operation.Name)
                {
                    case "AddCondition":
                        guarded = args[0] is Condition;
                        return null;
                    case "StringSetAsync":
                        Assert.AreEqual($"call:{Demo}:room", args[0].ToString());
                        updated = args[1].ToString();
                        return Task.FromResult(true);
                    case "KeyDeleteAsync":
                        updated = null;
                        return Task.FromResult(true);
                    case "KeyExpireAsync":
                        Assert.AreEqual(TimeSpan.FromSeconds(args[0].ToString() == "activities:chat:calls" ? 45 : 7200), args[1]);
                        return Task.FromResult(true);
                    case "ExecuteAsync" when args[0] is string command:
                        Assert.AreEqual("XADD", command);
                        var values = (object[])args[1];
                        CollectionAssert.AreEqual(new[] { "activities:chat:calls", "MINID", "~", "970000-0", "*", "payload" },
                            values.Take(6).Select(v => v.ToString()).ToArray());
                        Assert.AreEqual("demo", values[7]);
                        Assert.AreEqual(Demo, values[8]);
                        pending.Add(Doc.Parse(values[6].ToString()));
                        return Task.FromResult<RedisResult>(null);
                    case "ExecuteAsync":
                        Assert.IsTrue(guarded);
                        if (Conflict != null)
                        {
                            Conflict();
                            return Task.FromResult(false);
                        }
                        State = updated;
                        Events.AddRange(pending);
                        Frames.AddRange(pending.Select(p => p.Object("frame")));
                        return Task.FromResult(true);
                    default:
                        throw new NotSupportedException(operation.Name);
                }
            });
        }
    }

    static readonly string Id = Guid.NewGuid().ToString();
    static Doc Join() => new Doc("action", "join").Add("callId", Id).Add("clientId", Guid.NewGuid().ToString())
        .Add("bundle", "AQ==").Add("nodeId", "owned-0");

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
        var store = new RoomStore();
        var sent = store.Frames;
        using var services = ChatStreamTest.RecordingRedis([], calls: store);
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
            var join = Join();
            join["nodeId"] = "owned-1";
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
            Assert.AreEqual("ended", sent[^1].Text("kind"));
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
            Assert.IsTrue(await receive(new Doc("action", "leave").Add("callId", Id)));
            await CallType.GetMethod("Close").CreateDelegate<Func<Task>>(next)();
            Assert.AreEqual("ended", sent[^1].Text("kind"));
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
            mock.Dispose();
            deadline.SetValue(null, 0L);
            Assert.IsFalse(await available());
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
        var store = new RoomStore { Demo = "true" };
        using var services = ChatStreamTest.RecordingRedis([], calls: store);
        var ctx = new DefaultHttpContext { RequestServices = services };
        ctx.Items[typeof(Clients)] = rooms.Database();
        ctx.Request.Headers["X-App-Session-Kind"] = "demo";
        var call = Activator.CreateInstance(CallType, ctx, new Doc("userId", "viewer").Add("hostTier", "admin"), "room");
        var receive = CallType.GetMethod("Receive").CreateDelegate<Func<Doc, Task<bool>>>(call);
        Assert.IsFalse(await receive(new Doc("action", "signal")));
        Assert.AreEqual(1, store.Reads);
        await CallType.GetMethod("Close").CreateDelegate<Func<Task>>(call)();
        Assert.AreEqual(1, store.Reads);
        Assert.AreEqual(0, store.Events.Count);
    }

    [TestMethod]
    public async Task NativeCallMembershipRetriesAndModeration()
    {
        var store = new RoomStore();
        using var services = ChatStreamTest.RecordingRedis([], calls: store);
        var ctx = new DefaultHttpContext { RequestServices = services };
        object Client(string user) => Activator.CreateInstance(CallType, ctx,
            new Doc("userId", user).Add("hostTier", user == "a" ? "admin" : ""), "room");
        string Session(object client) => (string)CallType.GetField("session", BindingFlags.Instance | BindingFlags.NonPublic).GetValue(client);
        Task<bool> Send(object client, Doc request) =>
            CallType.GetMethod("Dispatch", BindingFlags.Instance | BindingFlags.NonPublic).CreateDelegate<Func<Doc, Task<bool>>>(client)(request);
        Doc Frame(string action) => new Doc("action", action).Add("callId", Id);
        var a = Client("a");
        var b = Client("b");
        var c = Client("c");
        var first = Join().Add("video", true);
        var second = Join().Add("video", BsonNull.Value);
        Assert.IsFalse(await Send(a, Frame("decline")));
        foreach (var bad in new[] { "callId", "clientId", "bundle", "video" })
        {
            var invalid = Join();
            invalid[bad] = bad == "video" ? "true" : "!";
            Assert.IsFalse(await Send(a, invalid));
        }
        var tooLong = Join();
        tooLong["bundle"] = new string('a', 8193);
        Assert.IsFalse(await Send(a, tooLong));
        Assert.IsTrue(await Send(a, first));
        Assert.AreEqual("roster", store.Frames[0].Text("kind"));
        Assert.AreEqual(Session(a), store.Events[1].Text("except"));
        Assert.IsTrue(await Send(a, first));
        Assert.IsFalse(await Send(a, second));
        Assert.IsFalse(await Send(b, first));
        var wrong = Join();
        wrong["nodeId"] = "owned-1";
        Assert.IsFalse(await Send(b, wrong));
        wrong = Join();
        wrong["callId"] = Guid.NewGuid().ToString();
        Assert.IsFalse(await Send(b, wrong));
        Assert.IsTrue(await Send(b, Frame("configuration").Add("nodes", new BsonArray()).Add("available", true)));
        Assert.IsTrue(store.Events[^1].Object("targets").Flag(Session(b)));
        Assert.IsTrue(await Send(b, Frame("decline")));
        Assert.IsTrue(store.Events[^1].Object("targets").Flag(Session(a)));
        var count = store.Events.Count;
        store.Conflict = () => {
            var changed = Doc.Parse(store.State);
            var member = changed.List("participants")[0].DeepClone().AsBsonDocument;
            member["sessionId"] = Session(c);
            member["clientId"] = Guid.NewGuid().ToString();
            member["userId"] = "c";
            member["moderator"] = false;
            changed.List("participants").Add(member);
            store.State = changed.ToJson();
            store.Conflict = null;
        };
        Assert.IsTrue(await Send(b, second));
        Assert.AreEqual(count + 1, store.Events.Count);
        CollectionAssert.AreEqual(new[] { "a", "c", "b" }, store.Frames[^1].List("participants").Select(p => p["userId"].AsString).ToArray());
        var mute = Frame("mute").Add("targetSessionId", Session(b));
        Assert.IsFalse(await Send(a, mute));
        Assert.IsFalse(await Send(c, mute.Add("muted", true)));
        Assert.IsFalse(await Send(a, Frame("mute").Add("targetSessionId", Session(a)).Add("muted", true)));
        Assert.IsFalse(await Send(a, Frame("mute").Add("targetSessionId", "gone").Add("muted", true)));
        foreach (var muted in new[] { true, false })
        {
            mute["muted"] = muted;
            Assert.IsTrue(await Send(a, mute));
            Assert.AreEqual(muted, store.Frames[^1]["participants"][2]["mutedByAdmin"].AsBoolean);
        }
        var commit = Frame("commit").Add("epoch", 0).Add("data", "opaque");
        Assert.IsFalse(await Send(b, commit));
        Assert.IsTrue(await Send(a, commit));
        Assert.IsFalse(await Send(a, commit));
        Assert.AreEqual("mls", store.Frames[^2].Text("kind"));
        Assert.AreEqual("committed", store.Frames[^1].Text("kind"));
        Assert.AreEqual(1, store.Frames[^1].CountOf("epoch"));
        var signal = Frame("signal").Add("targetSessionId", Session(a));
        Assert.IsFalse(await Send(b, signal));
        Assert.IsTrue(await Send(b, signal.Add("data", new string('x', 49152))));
        Assert.AreEqual(Session(b), store.Events[^1].Text("except"));
        Assert.AreEqual(3, store.Events[^1].Object("targets").ElementCount);
        foreach (var target in new[] { Session(b), "gone" })
            Assert.IsFalse(await Send(b, Frame("signal").Add("targetSessionId", target).Add("data", "x")));
        Assert.IsFalse(await Send(b, Frame("unknown").Add("data", "x")));
        signal["data"] = new string('x', 49153);
        Assert.IsFalse(await Send(b, signal));
        Assert.IsTrue(await Send(b, Frame("disconnect")));
        Assert.IsFalse(await Send(b, signal));
        Assert.IsTrue(await Send(c, Frame("leave")));
        Assert.IsTrue(await Send(a, Frame("disconnect")));
        Assert.IsNull(store.State);
        Assert.AreEqual("ended", store.Frames[^1].Text("kind"));
        store.Conflict = () => {};
        Assert.IsFalse(await Send(a, first));
        Assert.IsNull(store.State);
        store.Conflict = null;
        for (int i = 0; i < 16; ++i) Assert.IsTrue(await Send(Client("peer"), Join()));
        Assert.IsFalse(await Send(a, first));
        Assert.AreEqual(16, store.Frames[^1].List("participants").Count);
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
