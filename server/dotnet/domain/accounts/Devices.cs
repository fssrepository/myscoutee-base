namespace MyScoutee;

public static class Devices
{
    internal static string Address(Doc data, int? status = null)
    {
        var firebase = data.Text("firebaseToken");
        var huawei = data.Text("huaweiToken");
        if (firebase != "" && huawei != "" || firebase.StartsWith("ios:", StringComparison.Ordinal)
            || firebase.StartsWith("hms:", StringComparison.Ordinal) || huawei.Length > 8188)
        {
            if (status.HasValue) throw Reject(status.Value);
            return "";
        }
        return huawei == "" ? firebase : "hms:" + huawei;
    }

    static async Task<IResult> Update(HttpContext ctx)
    {
        var user = await Session.Identify(ctx);
        var remove = HttpMethods.IsDelete(ctx.Request.Method);
        var data = remove && ctx.Request.ContentLength is (null or 0) && !ctx.Request.Headers.ContainsKey("Transfer-Encoding")
            ? new Doc { { "deviceId", ctx.Param("deviceId") }, { "firebaseToken", ctx.Param("firebaseToken") } }
            : await ctx.Body(allowNull: true);
        foreach (var field in new[] { "deviceId", "platform", "firebaseToken", "huaweiToken" })
            if (data.GetValue(field, BsonNull.Value) is not (BsonString or BsonNull)) throw Reject(400);
        if (data.GetValue("notificationsEnabled", BsonNull.Value) is not (BsonBoolean or BsonNull)) throw Reject(400);
        var device = data.Text("deviceId");
        var platform = data.Text("platform");
        var firebase = data.Text("firebaseToken");
        var huawei = data.Text("huaweiToken");
        var address = Address(data, 400);
        var uid = user.Text("userId");
        if (uid == "" || device == "" && address == "") return Results.Ok();
        if (!remove && ((platform == "huawei-native") != (huawei != "") || platform == "ios-native" && firebase.Length > 8188))
            throw Reject(400);
        var ts = Iso();
        var record = new Doc {
            { "deviceId", device == "" ? NameUuid(address) : device }, { "platform", platform },
            { huawei == "" ? "firebaseToken" : "huaweiToken", huawei == "" ? firebase : huawei },
            { "notificationsEnabled", data.GetValue("notificationsEnabled", true) != BsonBoolean.False },
            { "lastRegisteredAtIso", ts }, { "lastSeenAtIso", ts }
        };
        var users = ctx.Db().Table("users");
        try
        {
            while (true)
            {
                var current = await users.Find(new Doc("userId", uid)).Project<Doc>(new Doc("devices", 1))
                    .FirstOrDefaultAsync(ctx.RequestAborted);
                if (current == null) return Results.Ok();
                var rows = current.List("devices").ToList();
                if (remove)
                {
                    if (rows.RemoveAll(item => item is not Doc row || (device == "" || device == row.Text("deviceId"))
                        && (Address(row, 503) == address || address == "")) == 0) return Results.Ok();
                }
                else
                {
                    var i = rows.FindIndex(item => item is Doc row && (device != "" && device == row.Text("deviceId")
                        || Address(row, 503) == address && address != ""));
                    if (i < 0) rows.Add(record);
                    else rows[i] = record;
                }
                var match = new Doc { { "_id", current["_id"] }, { "devices", current.GetValue("devices", BsonNull.Value) } };
                var update = new Doc("$set", new Doc("devices", new BsonArray(rows)));
                if ((await users.UpdateOneAsync(match, update, cancellationToken: ctx.RequestAborted)).MatchedCount > 0)
                    return Results.Ok();
            }
        }
        catch (MongoException) { throw Reject(503); }
    }
    public static Task RemoveRejectedDevice(IMongoDatabase db, string userId, string deviceId, string address)
    {
        var match = new Doc("deviceId", deviceId);
        var absent = new Doc("$in", new BsonArray { BsonNull.Value, "" });
        if (address.StartsWith("hms:", StringComparison.Ordinal))
        {
            match["huaweiToken"] = address[4..];
            match["firebaseToken"] = absent;
        }
        else
        {
            var ios = address.StartsWith("ios:", StringComparison.Ordinal);
            match["firebaseToken"] = ios ? address[4..] : address;
            match["huaweiToken"] = absent;
            match["platform"] = ios ? new BsonString("ios-native") : new Doc("$ne", "ios-native");
        }
        return db.Table("users").UpdateOneAsync(new Doc("userId", userId), new Doc("$pull", new Doc("devices", match)));
    }

    public static void MapDevices(this WebApplication app) => app.MapMethods("/activities/chats/devices", ["POST", "DELETE"], (Func<HttpContext, Task<IResult>>)Update);
}
