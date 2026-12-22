namespace MyScoutee;

public static class Realtime
{
    public static void MapRealtime(this WebApplication app)
    {
        app.MapPost("/auth/me/realtime/long-poll", async (HttpContext ctx) =>
        {
            var user = await Session.Identify(ctx);
            await ctx.Body();
            var userId = user.Text("userId");
            var profileStatus = user.Text("profileStatus");
            var counters = Profile.Menu(user);
            var chat = (Dictionary<string, object?>)counters["chat"]!;
            var support = (Dictionary<string, object?>)chat["supportCases"]!;
            var values = string.Join(", ", support.Select(kv => $"{kv.Key}={kv.Value}"));
            var cursor = $"{userId.Replace(":", "%3A")}:{counters["chats"]}:{counters["notifications"]}:UserSupportCaseCountersDto[{values}]:{profileStatus}";
            var notificationDevices = user.List("devices").OfType<BsonDocument>().Select(d => new { deviceId = d.Text("deviceId"), notificationsEnabled = d.Flag("notificationsEnabled") });
            return Results.Json(new { userId, profileStatus, cursor, counters, notificationDevices, locationCoordinates = user.Value("locationCoordinates"), serverTsIso = Iso() });
        });
    }
}
