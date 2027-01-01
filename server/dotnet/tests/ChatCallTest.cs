using System;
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
    [TestMethod]
    public async Task OnlyTargetedSessionsWithCurrentRoomAccessReceiveCallFrames()
    {
        var rooms = new MongoRead.Script("chats") { Rows = [new Doc("id", "room").Add("ownerUserId", "viewer")] };
        var ctx = new DefaultHttpContext();
        ctx.Items[typeof(Clients)] = rooms.Database();
        var type = typeof(ChatRooms).Assembly.GetType("MyScoutee.Call", true);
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
