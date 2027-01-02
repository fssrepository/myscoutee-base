using System;
using System.Threading.Tasks;
using System.Collections.Generic;
using Microsoft.Extensions.DependencyInjection;
using Doc = MongoDB.Bson.BsonDocument;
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
        var bootstrap = Environment.GetEnvironmentVariable("OPERATOR_BOOTSTRAP_EMAIL");
        try
        {
            var users = new MongoRead.Script("users") {
                Rows = [new BsonDocument("userId", "child").Add("workspaceGroupId", "g"),
                    new BsonDocument(), new BsonDocument("userId", "owner").Add("workspaceGroupId", " ")]
            };
            var queue = users.Related = new MongoRead.Script("notificationOutbox") {
                Rows = [new BsonDocument("_id", "existing")]
            };
            var notify = typeof(ChatAlerts).Assembly.GetType("MyScoutee.ReleaseAlerts").GetMethod("Notify")
                .CreateDelegate<Func<Bootstrap.Store, Catalog, IMongoDatabase, string, Task>>();
            Environment.SetEnvironmentVariable("OPERATOR_USER", " ; ");
            Environment.SetEnvironmentVariable("OPERATOR_BOOTSTRAP_EMAIL", null);
            await notify(null, null, null, "no-recipients");
            Environment.SetEnvironmentVariable("OPERATOR_USER", "operator@example.org");
            await notify(null, null, null, " ");
            await notify(null, null, users.Database(), "v2");
            Assert.IsTrue(users.Filter["operator"].AsBoolean);
            Assert.AreEqual("D", users.Filter["status"]["$ne"].AsString);
            Assert.AreEqual(1, queue.Finds);
            Assert.AreEqual("role:release-available:v2:owner", queue.Filter["_id"].AsString);

            var items = new List<Doc>();
            var inbox = new List<Doc>();
            var counters = new List<int>();
            var events = new List<string>();
            IMongoDatabase Database()
            {
                var people = new MongoRead.Script("users") {
                    Rows = [new Doc("userId", "owner").Add("locationCoordinates", new Doc("latitude", 1.0).Add("longitude", 2.0))
                        .Add("devices", new BsonArray { new Doc("deviceId", "phone").Add("firebaseToken", "secret")
                            .Add("notificationsEnabled", true) })],
                    Update = (q, u) => {
                        Assert.AreEqual("owner", q["userId"].AsString);
                        counters.Add(u["$inc"]["activities.notifications"].AsInt32);
                        return new UpdateResult.Acknowledged(1, 1, null);
                    }
                };
                var outbox = people.Related = new MongoRead.Script("notificationOutbox") {
                    Rows = [], Update = (q, u) => {
                        items.Add(u["$setOnInsert"].AsBsonDocument);
                        return new UpdateResult.Acknowledged(0, 0, q["_id"].AsString.Contains(":lost:") ? null : q["_id"]);
                    }
                };
                var labels = outbox.Related = new MongoRead.Script("i18n_bundles") { Rows = [new Doc("version", "v1")] };
                var texts = labels.Related = new MongoRead.Script("i18n_messages") {
                    Rows = [new Doc("key", "notification.kind.release-available.title").Add("value", "New version"),
                        new Doc("key", "notification.kind.release-available.message").Add("value", "Version {releaseVersion}")]
                };
                var cfg = texts.Related = new MongoRead.Script("deploymentConfigurations") {
                    SelectRows = _ => items.Count == 5 ? [new Doc("firebase", new Doc("active", "false"))] :
                        items.Count >= 4 ? [] : [new Doc("firebase", new Doc("active", true))
                        .Add("branding", new Doc("productName", " Community ").Add("logoUrl", "/brand").Add("revision", 4))]
                };
                var notices = cfg.Related = new MongoRead.Script("userNotifications") {
                    Update = (q, u) => {
                        inbox.Add(u["$setOnInsert"].AsBsonDocument);
                        return new UpdateResult.Acknowledged(0, 0, q["syncKey"].AsString.Contains(":old:") ? null : q["syncKey"]);
                    }
                };
                notices.Related = new MongoRead.Script("mcpEventSubscriptions") {
                    SelectRows = q => { events.Add(q["ownerUserId"].AsString); return []; }
                };
                return people.Database();
            }
            var real = Database();
            var demo = Database();
            using var services = RedisFixture.Services(null, real, demo);
            var store = services.GetRequiredService<Bootstrap.Store>();
            var catalog = services.GetRequiredService<Catalog>();
            foreach (var tag in new[] { "v3", "lost", "old", "demo", "off" })
                await notify(store, catalog, tag == "demo" ? demo : real, tag);
            var item = items[0];
            var payload = item["payload"];
            Assert.AreEqual("Community", payload["productName"].AsString);
            Assert.AreEqual("4", payload["productBrandingRevision"].AsString);
            Assert.AreEqual("/brand", payload["icon"].AsString);
            Assert.AreEqual("/brand", payload["badge"].AsString);
            Assert.AreEqual("updates", payload["roleTarget"].AsString);
            Assert.AreEqual("app-admin:operator", payload["recipientScope"].AsString);
            Assert.AreEqual("/operator?notificationTarget=updates", item["clickUrl"].AsString);
            Assert.AreEqual(64, item["firebaseDevices"]["owner"]["phone"].AsString.Length);
            Assert.IsFalse(items[3]["firebaseDeliveryRequested"].AsBoolean);
            Assert.AreEqual(0, items[3]["firebaseDevices"]["owner"].AsBsonDocument.ElementCount);
            Assert.IsFalse(items[4]["payload"].AsBsonDocument.Contains("icon"));
            Assert.HasCount(4, inbox);
            Assert.AreEqual("Version v3", inbox[0]["message"].AsString);
            Assert.AreEqual("role:release-available:v3:owner", inbox[0]["outboxId"].AsString);
            CollectionAssert.AreEqual(new[] { 1, 1, 1 }, counters);
            CollectionAssert.Contains(events, "owner");
            var firebase = Environment.GetEnvironmentVariable("FIREBASE_ENABLED");
            try
            {
                Environment.SetEnvironmentVariable("FIREBASE_ENABLED", "false");
                await notify(store, catalog, real, "invalid");
                Assert.IsFalse(items[^1]["firebaseDeliveryRequested"].AsBoolean);
                Environment.SetEnvironmentVariable("FIREBASE_ENABLED", "TRUE");
                await notify(store, catalog, real, "startup");
                Assert.AreEqual(item["firebaseDevices"]["owner"]["phone"], items[^1]["firebaseDevices"]["owner"]["phone"]);
            }
            finally { Environment.SetEnvironmentVariable("FIREBASE_ENABLED", firebase); }
        }
        finally
        {
            Environment.SetEnvironmentVariable("OPERATOR_USER", previous);
            Environment.SetEnvironmentVariable("OPERATOR_BOOTSTRAP_EMAIL", bootstrap);
        }
    }
}
