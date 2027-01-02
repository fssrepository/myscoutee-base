namespace MyScoutee;

public static class NotificationIndexes
{
    public static async Task EnsureRules(IMongoDatabase db, CancellationToken token)
    {
        var pending = Builders<Doc>.IndexKeys.Ascending("collapseKey").Ascending("status");
        await db.Table("notificationOutbox").Indexes.CreateOneAsync(new CreateIndexModel<Doc>(
            pending, new CreateIndexOptions { Name = "notification_outbox_collapse_status" }), cancellationToken: token);
        var indexes = db.Table("notificationRuleConfigs").Indexes;
        var keys = Builders<Doc>.IndexKeys.Ascending("baseGroupId").Ascending("ruleKey");
        var options = new CreateIndexOptions { Name = "notification_rule_group_key", Unique = true };
        await indexes.CreateOneAsync(new CreateIndexModel<Doc>(keys, options), cancellationToken: token);
        const string previous = "notification_rule_config_rule_key";
        using var cursor = await indexes.ListAsync(token);
        foreach (var index in await cursor.ToListAsync(token))
        {
            if (index.Text("name") != previous) continue;
            try { await indexes.DropOneAsync(previous, token); }
            catch (MongoCommandException error) when (error.Code == 27)
            {
                // Another worker may have retired the same index after the lookup.
            }
            break;
        }
    }
}
