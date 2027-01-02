using System.Text.RegularExpressions;
namespace MyScoutee;

static class ReleaseAlerts
{
    static readonly Doc Fields = Doc.Parse(File.ReadAllText(Path.Combine(AppContext.BaseDirectory, "../../resources/platform/release-notification.json")));
    public static async Task Notify(Store store, Catalog catalog, IMongoDatabase db, string tag)
    {
        if (string.IsNullOrWhiteSpace(tag)) return;
        var addresses = Env("OPERATOR_USER") + " " + Env("OPERATOR_BOOTSTRAP_EMAIL");
        var emails = Regex.Split(addresses.ToLowerInvariant(), @"[,;\s]+").Where(s => s.Length > 0).ToArray();
        if (emails.Length == 0) return;
        var where = new Doc { { "email", new Doc("$in", new BsonArray(emails)) }, { "operator", true }, { "status", new Doc("$ne", "D") } };
        var projection = new Doc { { "userId", 1 }, { "workspaceGroupId", 1 }, { "devices", 1 }, { "locationCoordinates", 1 }, { "integrationAccess", 1 } };
        Dictionary<string, string>? labels = null;
        var rows = db.Table("notificationOutbox");
        foreach (var user in await db.Table("users").Find(where).Project<Doc>(projection).ToListAsync())
        {
            var uid = user.Text("userId");
            if (uid == "" || user.Text("workspaceGroupId") != "") continue;
            var key = "role:release-available:" + tag + ":" + uid;
            if (await rows.Find(new Doc("_id", key)).AnyAsync()) continue;
            labels ??= (await catalog.Load(db, "en")).Data!;
            var title = labels[Fields.Text("notification_title_key")]; var body = labels[Fields.Text("notification_message_key")].Replace("{releaseVersion}", tag);
            var ts = Jobs.Stamp(DateTime.UtcNow);
            var cfg = await db.Table("deploymentConfigurations").Find(new Doc("_id", "deployment-configuration")).Project<Doc>(new Doc("firebase.active", 1).Add("branding", 1)).FirstOrDefaultAsync();
            var payload = new Doc(Fields) {
                { "releaseVersion", tag }, { "title", title }, { "body", body }, { "tag", "release-available-" + tag },
                { "entityType", "operator" }, { "entityId", tag }, { "recipientScope", "app-admin:operator" }
            };
            payload.AddRange(ChatAlerts.NotificationBrand(cfg.Object("branding")));
            if (payload.Text("productLogoUrl") != "") payload["icon"] = payload["badge"] = payload["productLogoUrl"];
            var firebase = db == store.Real && (cfg.Object("firebase").Flag("active") || Credentials.FirebaseEnabled);
            var huawei = db == store.Real && Delivery.HuaweiCredentials() != null;
            var snapshot = ChatAlerts.DeliveryDevices(user, firebase, huawei);
            var common = new Doc { { "title", title }, { "payload", payload }, { "createdDate", ts }, { "updatedDate", ts }, { "createdUser", "operator" }, { "updatedUser", "operator" } };
            var item = new Doc(common) { { "syncKey", key }, { "notificationType", Fields["type"] }, { "entityType", "operator" }, { "entityId", tag }, { "recipientScope", "app-admin:operator" }, { "recipientUserIds", new BsonArray { uid } }, { "deliveryStrategy", "direct" }, { "firebaseDevices", new Doc(uid, snapshot) }, { "firebaseDeliveryRequested", firebase || huawei }, { "body", body }, { "clickUrl", Fields["url"] }, { "tag", payload["tag"] }, { "collapseKey", key }, { "status", "pending" }, { "pendingCounterTracked", true }, { "retryCount", 0 }, { "nextRetryAt", ts }, { "tokenSuccessCount", 0 }, { "tokenFailureCount", 0 } };
            var options = new UpdateOptions { IsUpsert = true };
            if ((await rows.UpdateOneAsync(new Doc("_id", key), new Doc("$setOnInsert", item), options)).UpsertedId == null) continue;
            var inbox = new Doc(common) { { "outboxId", key }, { "recipientUserId", uid }, { "kind", Fields["type"] }, { "category", "app-admin" }, { "message", body }, { "sourceType", "operator" }, { "sourceId", tag }, { "actionPath", Fields["url"] }, { "revision", 1 }, { "occurrenceCount", 1 } };
            if ((await db.Table("userNotifications").UpdateOneAsync(new Doc("syncKey", key + ":" + uid), new Doc("$setOnInsert", inbox), options)).UpsertedId != null) await db.Table("users").UpdateOneAsync(new Doc("userId", uid), new Doc("$inc", new Doc("activities.notifications", 1)));
            if (db == (IntegrationSettings.DemoRealm ? store.Demo : store.Real)) await Events.Enqueue(db, user, key);
        }
    }
}
