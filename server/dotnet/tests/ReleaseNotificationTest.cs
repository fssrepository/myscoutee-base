using System;
using System.Threading.Tasks;
using Microsoft.VisualStudio.TestTools.UnitTesting;
using MongoDB.Bson;
using MongoDB.Driver;

namespace MyScoutee.Tests;

[TestClass]
[DoNotParallelize]
public sealed class ReleaseNotificationTest
{
    [TestMethod]
    public async Task OnlyPrimaryOperatorsAreCheckedForPriorDelivery()
    {
        var previous = Environment.GetEnvironmentVariable("OPERATOR_USER");
        try
        {
            Environment.SetEnvironmentVariable("OPERATOR_USER", "operator@example.org");
            var users = new MongoRead.Script("users") {
                Rows = [new BsonDocument("userId", "child").Add("workspaceGroupId", "g"),
                    new BsonDocument(), new BsonDocument("userId", "owner").Add("workspaceGroupId", " ")]
            };
            var queue = users.Related = new MongoRead.Script("notificationOutbox") {
                Rows = [new BsonDocument("_id", "existing")]
            };
            var notify = typeof(ChatAlerts).Assembly.GetType("MyScoutee.ReleaseAlerts").GetMethod("Notify")
                .CreateDelegate<Func<Bootstrap.Store, Catalog, IMongoDatabase, string, Task>>();
            await notify(null, null, null, " ");
            await notify(null, null, users.Database(), "v2");
            Assert.IsTrue(users.Filter["operator"].AsBoolean);
            Assert.AreEqual("D", users.Filter["status"]["$ne"].AsString);
            Assert.AreEqual(1, queue.Finds);
            Assert.AreEqual("role:release-available:v2:owner", queue.Filter["_id"].AsString);
        }
        finally { Environment.SetEnvironmentVariable("OPERATOR_USER", previous); }
    }
}
