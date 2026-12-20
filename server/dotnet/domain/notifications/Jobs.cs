using Microsoft.Extensions.Hosting;
using Microsoft.Extensions.Logging;
namespace MyScoutee;

public delegate Task<int> Job(IMongoDatabase db, bool demo, DateTime now);
public sealed class Jobs(Store store, Catalog catalog, Dictionary<string, Job> handlers, ILogger<Jobs> logger) : BackgroundService
{
    public static string Stamp(DateTime at) => at.ToUniversalTime().ToString("yyyy-MM-dd'T'HH:mm:ss.fff'Z'");
    protected override async Task ExecuteAsync(CancellationToken stoppingToken)
    {
        var nextCheck = DateTime.UtcNow.AddMinutes(2);
        while (!stoppingToken.IsCancellationRequested)
        {
            if (handlers.ContainsKey("integration-webhooks") && DateTime.UtcNow >= nextCheck)
            {
                try { await Updates.Check(store, catalog, stoppingToken); }
                catch (OperationCanceledException) when (stoppingToken.IsCancellationRequested) { return; }
                catch (Exception e) { logger.LogWarning("Release check failed ({Kind})", e.GetType().Name); }
                nextCheck = DateTime.UtcNow.AddHours(6);
            }
            foreach (var db in new[] { store.Real, store.Demo }.Distinct())
            {
                try { await Tick(db, stoppingToken); }
                catch (OperationCanceledException) when (stoppingToken.IsCancellationRequested) { return; }
                catch (Exception e) { logger.LogWarning("Scheduler unavailable ({Kind})", e.GetType().Name); }
            }
            await Task.Delay(TimeSpan.FromSeconds(handlers.ContainsKey("integration-webhooks") ? 1 : 10), stoppingToken);
        }
    }
    async Task Tick(IMongoDatabase db, CancellationToken cancel)
    {
        var jobs = db.Table("notificationRuleConfigs");
        var where = new Doc { { "enabled", true }, { "baseGroupId", BsonNull.Value }, { "ruleKey", new Doc("$in", new BsonArray(handlers.Keys)) }, { "triggerKind", new Doc("$in", new BsonArray { "timed", "scheduled_process" }) } };
        foreach (var rule in await jobs.Find(where).Project<Doc>(new Doc { { "ruleKey", 1 }, { "timing", 1 }, { "runState.lastRunAtIso", 1 } }).ToListAsync(cancel))
        {
            var key = rule.Text("ruleKey"); var timing = rule.Object("timing"); var seconds = timing.CountOf("intervalSeconds"); var now = DateTime.UtcNow;
            var last = rule.Object("runState").Text("lastRunAtIso");
            if (timing.Text("mode") != "interval" || seconds < 1 || DateTimeOffset.TryParse(last, out var prev) && prev.UtcDateTime.AddSeconds(seconds) > now) continue;
            if (TimeOnly.TryParse(timing.Text("time"), out var first) && first != TimeOnly.MinValue && TimeOnly.FromDateTime(TimeZoneInfo.ConvertTimeFromUtc(now, TimeZoneInfo.FindSystemTimeZoneById(timing.Text("timezone")))) < first) continue;
            if (key == "integration-webhooks" && db != (IntegrationSettings.DemoRealm ? store.Demo : store.Real)) continue;
            if (key == "integration-webhooks" && !await db.Table("integrationWebhookDeliveries").Find(new Doc("status", new Doc("$in", new BsonArray { "PENDING", "RETRY", "SENDING" }))).AnyAsync(cancel)) continue;
            if (key == "notification-outbox" && !await db.Table("notificationOutbox").Find(new Doc { { "baseGroupId", BsonNull.Value }, { "$or", new BsonArray { new Doc("status", "pending"), new Doc { { "status", "running" }, { "lockedUntil", new Doc("$lte", Stamp(now)) } } } } }).AnyAsync(cancel)) continue;
            var start = Stamp(now);
            var match = new Doc { { "_id", rule["_id"] }, { "enabled", true }, { "runState.lastRunAtIso", last == "" ? new Doc("$in", new BsonArray { BsonNull.Value, "" }) : new BsonString(last) }, { "$or", new BsonArray { new Doc("runState.currentStatus", new Doc("$ne", "running")), new Doc("runState.startedAtIso", BsonNull.Value), new Doc("runState.startedAtIso", new Doc("$lte", Stamp(now.AddHours(-2)))) } } };
            var fields = new Doc { { "runState.currentStatus", "running" }, { "runState.startedAtIso", start }, { "runState.finishedAtIso", "" }, { "runState.durationMillis", 0 }, { "runState.progressPercent", 0 }, { "runState.progressDetail", key }, { "updatedUser", key }, { "updatedDate", start } };
            if ((await jobs.UpdateOneAsync(match, new Doc("$set", fields), cancellationToken: cancel)).MatchedCount == 0) continue;
            var status = "completed"; var count = 0;
            try { count = await handlers[key](db, db != store.Real, now); }
            catch (Exception e) { logger.LogWarning("Job {Rule} failed ({Kind})", key, e.GetType().Name); status = "failed"; }
            var end = DateTime.UtcNow; var finish = Stamp(end); var elapsed = Math.Max(0, (long)(end - now).TotalMilliseconds); var detail = key + "." + status;
            var entry = new Doc { { "id", Guid.NewGuid().ToString() }, { "runnerUser", key }, { "trigger", "scheduled" }, { "startedAtIso", start }, { "finishedAtIso", finish }, { "status", status }, { "processedCount", count }, { "durationMillis", elapsed }, { "detail", detail } };
            fields = new Doc { { "runState.currentStatus", status }, { "runState.progressPercent", 100 }, { "runState.progressDetail", detail }, { "runState.lastRunAtIso", finish }, { "runState.lastRunCount", count }, { "runState.lastRunStatus", status }, { "runState.lastRunDetail", detail }, { "runState.lastRunUser", key }, { "runState.durationMillis", elapsed }, { "runState.finishedAtIso", finish }, { "updatedUser", key }, { "updatedDate", finish } };
            if (status == "completed") fields["runState.pendingClaimedCount"] = 0;
            await jobs.UpdateOneAsync(new Doc { { "_id", rule["_id"] }, { "runState.startedAtIso", start }, { "runState.currentStatus", "running" } }, new Doc { { "$set", fields }, { "$push", new Doc("runHistory", new Doc { { "$each", new BsonArray { entry } }, { "$position", 0 }, { "$slice", 12 } }) } });
        }
    }
}
