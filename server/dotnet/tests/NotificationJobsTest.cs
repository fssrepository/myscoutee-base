using System;
using System.Collections.Generic;
using System.Reflection;
using System.Threading;
using System.Threading.Tasks;
using Microsoft.Extensions.DependencyInjection;
using Microsoft.Extensions.Logging.Abstractions;
using Microsoft.VisualStudio.TestTools.UnitTesting;
using MongoDB.Bson;
using MongoDB.Driver;
using Doc = MongoDB.Bson.BsonDocument;

namespace MyScoutee.Tests;

[TestClass]
public sealed class NotificationJobsTest
{
    static readonly Func<Doc, DateTime, bool> Due = typeof(Jobs).Assembly.GetType("MyScoutee.Schedule")!
        .GetMethod("Due", BindingFlags.Static | BindingFlags.NonPublic)!.CreateDelegate<Func<Doc, DateTime, bool>>();

    [TestMethod]
    public void IntervalsOpenAtCalendarBoundaries()
    {
        foreach (var (zone, unit, last, expected) in new[] {
            ("UTC", "seconds", "2026-01-01T23:59:59Z", "2026-01-02T00:00:00Z"),
            ("UTC", "hours", "2026-01-01T23:05:07Z", "2026-01-02T00:05:07Z"),
            ("UTC", "weeks", "2026-01-31T08:05:00Z", "2026-02-07T08:05:00Z"),
            ("UTC", "years", "2024-02-29T08:05:00Z", "2025-02-28T08:05:00Z"),
            ("UTC", "minutes", "2026-09-02T06:49:51.458Z", "2026-09-02T06:50:00Z"),
            ("Europe/Budapest", "days", "2026-03-28T08:00:00Z", "2026-03-29T07:00:00Z"),
            ("Europe/Budapest", "days", "2026-03-28T01:30:00Z", "2026-03-29T01:30:00Z"),
            ("Europe/Budapest", "days", "2026-10-24T00:30:00Z", "2026-10-25T00:30:00Z"),
            ("UTC", "months", "2026-01-31T02:00:00Z", "2026-02-28T02:00:00Z"),
        })
        {
            var at = DateTimeOffset.Parse(expected).UtcDateTime;
            var timing = new Doc { { "mode", "interval" }, { "time", "00:00" }, { "timezone", zone },
                { "intervalUnit", unit }, { "intervalAmount", 1 }, { "intervalSeconds", 13 } };
            var rule = new Doc { { "timing", timing }, { "runState", new Doc("lastRunAtIso", last) } };
            Assert.IsFalse(Due(rule, at.AddTicks(-1)), unit);
            Assert.IsTrue(Due(rule, at), unit);
        }
    }

    [TestMethod]
    public void AutumnOverlapPreservesPreviousOffset()
    {
        var timing = new Doc { { "mode", "interval" }, { "time", "00:00" }, { "timezone", "Europe/Bratislava" },
            { "intervalUnit", "weeks" }, { "intervalAmount", 52 } };
        var rule = new Doc { { "timing", timing }, { "runState", new Doc("lastRunAtIso", "2025-10-26T01:30:00Z") } };
        Assert.IsFalse(Due(rule, DateTimeOffset.Parse("2026-10-25T00:30:00Z").UtcDateTime));
        Assert.IsTrue(Due(rule, DateTimeOffset.Parse("2026-10-25T01:30:00Z").UtcDateTime));
        // A slot has no preferred offset and runs at the first occurrence.
        var slot = new Doc { { "frequency", "one-time" }, { "date", "2026-10-25" },
            { "time", "02:30" }, { "timezone", "Europe/Bratislava" } };
        Assert.IsTrue(Due(new Doc("scheduleSlots", new BsonArray { slot }),
            DateTimeOffset.Parse("2026-10-25T00:30:00Z").UtcDateTime));
    }

    [TestMethod]
    public void LegacyIntervalsAndInvalidClocks()
    {
        var at = DateTimeOffset.Parse("2026-09-02T06:50:00Z").UtcDateTime;
        var state = new Doc("lastRunAtIso", "2026-09-02T06:49:51Z");
        bool Ready(Doc timing) => Due(new Doc { { "runState", state }, { "timing", timing } }, at);
        var interval = new Doc { { "mode", "interval" }, { "time", "06:50" } };
        Assert.IsFalse(Ready(interval));
        interval["intervalMinutes"] = 1;
        Assert.IsTrue(Ready(interval));
        interval["intervalAmount"] = 1;
        interval["intervalUnit"] = "bad";
        interval["intervalSeconds"] = 9;
        Assert.IsTrue(Ready(interval));
        interval["intervalSeconds"] = 60;
        Assert.IsTrue(Ready(interval));
        interval["intervalAmount"] = 999999;
        interval["intervalUnit"] = "years";
        Assert.IsFalse(Ready(interval));
        interval.Remove("time");
        Assert.IsFalse(Ready(interval));
        interval["time"] = "25:00";
        Assert.IsFalse(Ready(interval));
        interval["time"] = "00:00";
        interval["timezone"] = "Bad/Zone";
        Assert.IsFalse(Ready(interval));
        Assert.IsFalse(Ready(new Doc("mode", "manual")));
        Assert.IsFalse(Ready(new Doc("mode", "yearly")));
        Assert.IsTrue(Due(new Doc("timing", new Doc { { "mode", "yearly" }, { "month", 2 }, { "dayOfMonth", 29 } }), at));
    }

    [TestMethod]
    public void WeeklySlotsWaitForImportAndReactivation()
    {
        var at = DateTimeOffset.Parse("2026-12-30T03:00:00Z").UtcDateTime;
        var state = new Doc("scheduleStartsAtIso", "");
        var slot = new Doc { { "frequency", "weekly" }, { "dayOfWeek", 3 }, { "time", "03:00" } };
        var slots = new BsonArray { BsonNull.Value, new Doc("enabled", false), new Doc("time", "99:99"), slot };
        var rule = new Doc { { "scheduleSlots", slots }, { "runState", state } };
        Assert.IsFalse(Due(rule, at));
        state["scheduleStartsAtIso"] = "2026-12-29T03:00:00Z";
        Assert.IsFalse(Due(rule, at.AddSeconds(-1)));
        Assert.IsTrue(Due(rule, at));
        state["lastRunAtIso"] = Jobs.Stamp(at);
        Assert.IsFalse(Due(rule, at.AddHours(1)));
        Assert.IsTrue(Due(rule, at.AddDays(7)));
        state["scheduleStartsAtIso"] = "2027-01-07T03:00:00Z";
        Assert.IsFalse(Due(rule, at.AddDays(9)));
    }

    [TestMethod]
    public void SlotDatesClampToMonthEndAndSelectLatestOccurrence()
    {
        var at = DateTimeOffset.Parse("2026-03-01T02:00:00Z").UtcDateTime;
        var state = new Doc("lastRunAtIso", "2026-02-27T23:59:59Z");
        foreach (var (frequency, date, expected) in new[] {
            ("one-time", "2026-02-30", false), ("one-time", "2026-02-28", true), ("one-time", "2026-03-02", false),
            ("bi-weekly", "2026-02-28", true), ("bi-weekly", "2026-02-21", false), ("yearly", "2024-02-29", true),
            ("yearly", "2025-03-02", false), ("monthly", "2026-01-31", true), ("monthly", "2026-01-01", false),
            ("daily", "", true),
        })
        {
            var slot = new Doc { { "frequency", frequency }, { "date", date }, { "dayOfWeek", 6 }, { "time", "03:00" } };
            var rule = new Doc { { "runState", state }, { "scheduleSlots", new BsonArray { slot } } };
            Assert.AreEqual(expected, Due(rule, at), frequency);
        }
        Assert.IsTrue(Due(new Doc { { "runState", state }, { "timing", new Doc("time", "02:00") } }, at));
        Assert.IsTrue(Due(new Doc("scheduleSlots", new BsonArray { new Doc("frequency", "bi-weekly") }), at));
        var annual = new Doc("timing", new Doc { { "mode", "yearly" }, { "month", 12 } });
        Assert.IsFalse(Due(annual, at));
        var daily = new Doc("scheduleSlots", new BsonArray { new Doc("frequency", "daily") });
        Assert.IsTrue(Due(daily, at));
        daily["runState"] = new Doc("scheduleStartsAtIso", Jobs.Stamp(at));
        Assert.IsFalse(Due(daily, at));
    }

    [TestMethod]
    public async Task OnlyClaimedJobsRunAndFinishUnderTheirOwnLease()
    {
        Doc Rule(string key) => new() { { "_id", 1 }, { "ruleKey", key },
            { "timing", new Doc { { "mode", "interval" }, { "time", "00:00" } } } };
        var previous = Rule("work");
        previous["runState"] = new Doc("lastRunAtIso", "2020-01-01T00:00:00Z");
        var writes = new List<(Doc Guard, Doc Update)>();
        var jobs = new MongoRead.Script("notificationRuleConfigs") {
            Rows = [new Doc("timing", new Doc("mode", "manual")), Rule("integration-webhooks"),
                Rule("notification-outbox"), Rule("work"), previous, Rule("work")],
            Related = new MongoRead.Script("notificationOutbox") { Related = new MongoRead.Script("integrationWebhookDeliveries") },
            Update = (guard, change) => {
                writes.Add((guard, change));
                return new UpdateResult.Acknowledged(writes.Count > 1 ? 1 : 0, 0, null);
            }
        };
        var db = jobs.Database();
        using var services = RedisFixture.Services(null, db, db);
        int runs = 0;
        Job work = (_, _, _) => ++runs == 1 ? Task.FromResult(3) : throw new InvalidOperationException("private");
        using var worker = new Jobs(services.GetRequiredService<Bootstrap.Store>(), null,
            new() { ["work"] = work, ["integration-webhooks"] = work, ["notification-outbox"] = work }, NullLogger<Jobs>.Instance);
        await (Task)typeof(Jobs).GetMethod("Tick", BindingFlags.NonPublic | BindingFlags.Instance)!
            .Invoke(worker, [db, CancellationToken.None])!;
        Assert.AreEqual(2, runs);
        Assert.AreEqual("2020-01-01T00:00:00Z", writes[1].Guard["runState.lastRunAtIso"].AsString);
        Assert.IsTrue(jobs.Filter["enabled"].AsBoolean);
        var fields = jobs.Options.Projection.Render(jobs.Render).Document;
        Assert.AreEqual(1, fields["runState.scheduleStartsAtIso"].AsInt32);
        Assert.AreEqual(1, fields["scheduleSlots"].AsInt32);
        foreach (var (index, status, count) in new[] { (2, "completed", 3), (4, "failed", 0) })
        {
            var (guard, update) = writes[index];
            Assert.AreEqual(writes[index - 1].Update["$set"]["runState.startedAtIso"], guard["runState.startedAtIso"]);
            Assert.AreEqual(status, update["$set"]["runState.lastRunStatus"].AsString);
            Assert.AreEqual(count, update["$set"]["runState.lastRunCount"].AsInt32);
        }
    }
}
