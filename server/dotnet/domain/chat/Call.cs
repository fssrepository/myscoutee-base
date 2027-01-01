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
    enum Mutation { Read, Save, Delete, Refresh }
    sealed record Transition(Mutation Operation, Doc? Room, List<Doc> Packets);

    Transition? Apply(Doc? room, Doc request)
    {
        string Field(string key) => request.GetValue(key, BsonNull.Value) is BsonString s ? s.Value : "";
        static bool ValidId(string id) => Guid.TryParseExact(id, "D", out var guid) && guid.ToString() == id;
        var action = Field("action");
        var uid = user.Text("userId");
        var moderator = Chats.IsChatAdmin(user);
        var packets = new List<Doc>();
        var members = room.List("participants");
        Doc Targets() => new(members.Select(p => new BsonElement(p["sessionId"].AsString, true)));
        void Send(string kind, Doc? targets = null, string? sender = null, string? except = null, string? payload = null)
        {
            var frame = new Doc {
                { "type", "call" }, { "chatId", chatId }, { "kind", kind }, { "callId", room!["id"] },
                { "video", room["video"] }, { "nodeId", room["node"] }, { "epoch", room["epoch"] },
                { "senderSessionId", BsonValue.Create(sender) }, { "data", BsonValue.Create(payload) }
            };
            if (kind == "roster") frame["participants"] = members;
            var packet = new Doc("chatId", chatId).Add("frame", frame);
            if (targets != null) packet["targets"] = targets;
            if (except != null) packet["except"] = except;
            packets.Add(packet);
        }
        if (action == "configuration")
        {
            var frame = new Doc {
                { "type", "call" }, { "chatId", chatId }, { "kind", action },
                { "nodes", request["nodes"] }, { "available", request["available"] }
            };
            packets.Add(new Doc("chatId", chatId).Add("targets", new Doc(session, true)).Add("frame", frame));
            if (room != null) Send("invite", new Doc(session, true));
            return new(Mutation.Read, room, packets);
        }
        var id = Field("callId");
        if (action != "disconnect" && (!ValidId(id) || room != null && room.Text("id") != id)) return null;
        var created = room == null;
        var me = members.OfType<Doc>().FirstOrDefault(p => p.Text("sessionId") == session);
        if (action == "join")
        {
            var client = Field("clientId");
            var bundle = Field("bundle");
            var node = Field("nodeId");
            if (!ValidId(client) || bundle.Length > 8192 || !Regex.IsMatch(bundle, @"\A[A-Za-z0-9+/]+={0,2}\z")) return null;
            if (request.GetValue("video", BsonNull.Value) is not (BsonBoolean or BsonNull)) return null;
            room ??= new Doc {
                { "id", id }, { "node", node }, { "video", request.Flag("video") },
                { "epoch", 0 }, { "participants", members }, { "muted", new Doc() }
            };
            if (room.Text("node") != node || me == null && members.Count >= 16) return null;
            if (members.OfType<Doc>().Any(p => p.Text("clientId") == client && p.Text("sessionId") != session)) return null;
            var member = new Doc {
                { "sessionId", session }, { "userId", uid }, { "clientId", client }, { "bundle", bundle },
                { "video", request.Flag("video") }, { "moderator", moderator }
            };
            if (me == null) members.Add(member);
            else if (member.Elements.Any(e => me[e.Name] != e.Value)) return null;
        }
        else if (room == null) return null;
        else if (action == "decline")
        {
            Send("declined", Targets(), session);
            return new(Mutation.Read, room, packets);
        }
        else if (me == null) return null;
        else if (action is "leave" or "disconnect")
        {
            members.Remove(me);
            if (members.Count == 0)
            {
                Send("ended");
                return new(Mutation.Delete, room, packets);
            }
        }
        else
        {
            var target = members.OfType<Doc>().FirstOrDefault(p => p.Text("sessionId") == Field("targetSessionId"));
            if (action == "mute")
            {
                if (!moderator || target == null || target.Text("userId") == uid ||
                    request.GetValue("muted", BsonNull.Value) is not BsonBoolean muted) return null;
                room.Object("muted")[target.Text("userId")] = muted;
            }
            else
            {
                if (request.GetValue("data", BsonNull.Value) is not BsonString data || data.Value.Length > 49152) return null;
                if (action == "commit")
                {
                    if (members[0] != me || request.GetValue("epoch", BsonNull.Value) != room["epoch"]) return null;
                    room["epoch"] = room["epoch"].AsInt32 + 1;
                    Send("mls", Targets(), session, session, data.Value);
                    Send("committed", new Doc(session, true));
                    return new(Mutation.Save, room, packets);
                }
                if (action != "signal" || target == null || target == me) return null;
                Send("signal", Targets(), session, session, data.Value);
                return new(Mutation.Refresh, room, packets);
            }
        }
        foreach (var member in members.OfType<Doc>())
            member["mutedByAdmin"] = room.Object("muted").Flag(member.Text("userId"));
        Send("roster", Targets());
        if (created) Send("invite", sender: session, except: session);
        return new(Mutation.Save, room, packets);
    }

    async Task<bool> Dispatch(Doc request)
    {
        var redis = ctx.Databases().Redis.GetDatabase();
        var demo = ctx.IsDemo() ? "true" : "false";
        RedisKey key = "call:" + demo + ":" + chatId;
        for (var attempt = 0; attempt < 16; ++attempt)
        {
            var stored = await redis.StringGetAsync(key);
            var change = Apply(stored.IsNull ? null : Doc.Parse(stored.ToString()), request);
            if (change == null) return false;
            var floor = ((long)(await redis.ExecuteAsync("TIME"))[0] - 30) * 1000 + "-0";
            var tx = redis.CreateTransaction();
            tx.AddCondition(stored.IsNull ? Condition.KeyNotExists(key) : Condition.StringEqual(key, stored));
            var writes = new List<Task>();
            switch (change.Operation)
            {
                case Mutation.Save:
                    writes.Add(tx.StringSetAsync(key, change.Room!.ToJson(), TimeSpan.FromHours(2)));
                    break;
                case Mutation.Delete:
                    writes.Add(tx.KeyDeleteAsync(key));
                    break;
                case Mutation.Refresh:
                    writes.Add(tx.KeyExpireAsync(key, TimeSpan.FromHours(2)));
                    break;
            }
            foreach (var packet in change.Packets)
                writes.Add(tx.ExecuteAsync("XADD", Stream, "MINID", "~", floor, "*", "payload", packet.ToJson(), "demo", demo));
            writes.Add(tx.KeyExpireAsync(Stream, TimeSpan.FromSeconds(45)));
            if (!await tx.ExecuteAsync()) continue;
            await Task.WhenAll(writes);
            return true;
        }
        return false;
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
