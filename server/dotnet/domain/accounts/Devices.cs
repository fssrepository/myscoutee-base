namespace MyScoutee;

public static class Devices
{
    static async Task<IResult> Update(HttpContext ctx)
    {
        var user = await Session.Identify(ctx);
        var remove = HttpMethods.IsDelete(ctx.Request.Method);
        var data = remove && ctx.Request.ContentLength is (null or 0) ? new Doc { { "deviceId", ctx.Param("deviceId") }, { "firebaseToken", ctx.Param("firebaseToken") } } : await ctx.Body();
        var device = data.Text("deviceId");
        var platform = data.Text("platform");
        var firebase = data.Text("firebaseToken");
        var huawei = data.Text("huaweiToken");
        if (firebase != "" && huawei != "" || firebase.StartsWith("ios:") || firebase.StartsWith("hms:") || huawei.Length > 8188) throw Reject(400);
        if (device == "" && firebase == "" && huawei == "") return Results.Ok();
        if (!remove && ((platform == "huawei-native") != (huawei != "") || platform == "ios-native" && firebase.Length > 8188)) throw Reject(400);
        var key = huawei == "" ? "firebaseToken" : "huaweiToken";
        var token = huawei == "" ? firebase : huawei;
        var ts = Iso();
        var record = new Doc{{"deviceId",device==""?NameUuid(huawei==""?firebase:"hms:"+huawei):device},{"platform",platform},{key,token},
      {"notificationsEnabled",data.GetValue("notificationsEnabled",true)!=BsonBoolean.False},{"lastRegisteredAtIso",ts},{"lastSeenAtIso",ts}};
        var users = ctx.Db().Table("users");
        var uid = user["userId"];
        for (var attempt = 0; attempt < 5; attempt++)
        {
            var rows = user.List("devices").OfType<Doc>().ToList();
            if (remove)
            {
                if (rows.RemoveAll(row => (device == "" || device == row.Text("deviceId")) && (token == "" || token == row.Text(key))) == 0) return Results.Ok();
            }
            else
            {
                var i = rows.FindIndex(row => device != "" && device == row.Text("deviceId") || token != "" && token == row.Text(key));
                if (i < 0) rows.Add(record); else rows[i] = record;
            }
            var match = new Doc { { "userId", uid }, { "devices", user.GetValue("devices", BsonNull.Value) } };
            if ((await users.UpdateOneAsync(match, new Doc("$set", new Doc("devices", new BsonArray(rows))))).MatchedCount > 0) return Results.Ok();
            user = await users.Find(new Doc("userId", uid)).Project<Doc>(new Doc("devices", 1)).FirstOrDefaultAsync() ?? throw Reject(401);
        }
        throw Reject(409);
    }
    public static void MapDevices(this WebApplication app) => app.MapMethods("/activities/chats/devices", ["POST", "DELETE"], (Func<HttpContext, Task<IResult>>)Update);
}
