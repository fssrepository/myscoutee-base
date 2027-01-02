using System;
using System.Collections.Generic;
using System.Linq;
using System.Threading;
using System.Threading.Tasks;
using Microsoft.VisualStudio.TestTools.UnitTesting;
using MongoDB.Bson;
using MongoDB.Driver;
using MongoDB.Driver.Core.Clusters;
using MongoDB.Driver.Core.Connections;
using MongoDB.Driver.Core.Servers;

namespace MyScoutee.Tests;

internal sealed class IndexDatabase(string step = "ok") : IAsyncCursor<BsonDocument>
{
    const string Previous = "notification_rule_config_rule_key";
    const string CurrentName = "notification_rule_group_key";
    public List<string> Calls { get; } = [];
    bool read;
    public IEnumerable<BsonDocument> Current
    {
        get
        {
            yield return new BsonDocument("name", CurrentName);
            if (step != "migrated") yield return new BsonDocument("name", Previous);
        }
    }
    public bool MoveNext(CancellationToken token = default)
    {
        if (read) return false;
        return read = true;
    }
    public Task<bool> MoveNextAsync(CancellationToken token = default) => Task.FromResult(MoveNext(token));
    public void Dispose() { }

    public IMongoDatabase Database() => MongoRead.Mock<IMongoDatabase>((operation, args) =>
    {
        Assert.AreEqual("GetCollection", operation.Name);
        var collection = (string)args[0];
        return MongoRead.Mock<IMongoCollection<BsonDocument>>((getter, _) =>
        {
            Assert.AreEqual("get_Indexes", getter.Name);
            return MongoRead.Mock<IMongoIndexManager<BsonDocument>>((method, parameters) =>
            {
                var render = new MongoRead.Script(collection).Render;
                var action = collection == "notificationOutbox" ? "pending" : method.Name;
                Calls.Add(action);
                if (action == step || (step == "concurrent" && action == "DropOneAsync"))
                {
                    var connection = new ConnectionId(new ServerId(new ClusterId(), new System.Net.DnsEndPoint("mock", 27017)));
                    throw new MongoCommandException(connection, action, new BsonDocument(), new BsonDocument("code", step == "concurrent" ? 27 : 13));
                }
                if (collection == "notificationOutbox")
                {
                    Assert.AreEqual("CreateOneAsync", method.Name);
                    var pending = (CreateIndexModel<BsonDocument>)parameters[0];
                    Assert.AreEqual(new BsonDocument("collapseKey", 1).Add("status", 1), pending.Keys.Render(render));
                    Assert.AreEqual("notification_outbox_collapse_status", pending.Options.Name);
                    Assert.IsFalse(pending.Options.Unique == true);
                    return Task.FromResult(pending.Options.Name);
                }
                if (collection == "chatMessages")
                {
                    Assert.AreEqual("CreateManyAsync", action);
                    var models = ((IEnumerable<CreateIndexModel<BsonDocument>>)parameters[0]).ToList();
                    Assert.AreEqual(2, models.Count);
                    foreach (var field in new[] { "url", "previewUrl" })
                    {
                        var model = models.Single(m => m.Options.Name == "media_attachments_" + field);
                        Assert.IsTrue(model.Options.Sparse == true);
                        Assert.AreEqual(new BsonDocument("attachments." + field, 1), model.Keys.Render(render));
                    }
                    return Task.FromResult<IEnumerable<string>>(models.Select(m => m.Options.Name));
                }
                Assert.AreEqual("notificationRuleConfigs", collection);
                switch (action)
                {
                    case "CreateOneAsync":
                        var index = (CreateIndexModel<BsonDocument>)parameters[0];
                        Assert.AreEqual(CurrentName, index.Options.Name);
                        Assert.IsTrue(index.Options.Unique == true);
                        Assert.AreEqual(new BsonDocument { { "baseGroupId", 1 }, { "ruleKey", 1 } }, index.Keys.Render(render));
                        return Task.FromResult(CurrentName);
                    case "ListAsync": return Task.FromResult<IAsyncCursor<BsonDocument>>(this);
                    case "DropOneAsync":
                        Assert.AreEqual(Previous, parameters[0]);
                        return Task.CompletedTask;
                    default: throw new AssertFailedException(action);
                }
            });
        });
    });
}
