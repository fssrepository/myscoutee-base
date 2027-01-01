using Microsoft.Extensions.DependencyInjection;
using static MyScoutee.IntegrationSettings;

namespace MyScoutee;

public static class Clients
{
    static async Task<(Doc User, string Access, Doc? Grant)> Access(HttpContext ctx)
    {
        var header = ctx.Header("Authorization");
        if (!header.StartsWith("Bearer ", StringComparison.OrdinalIgnoreCase)) throw Reject(401);
        var value = header[7..].Trim();
        var admin = ctx.Request.Path.StartsWithSegments("/admin-client");
        var mcp = value.StartsWith("mca_", StringComparison.Ordinal);
        if (mcp && admin) throw Reject(401);
        if (mcp) ctx.Items[typeof(Clients)] = Realm(ctx);
        var db = ctx.Db();
        Doc? token, grant = null;
        if (mcp)
        {
            var resource = (await Endpoint(db)).Origin + "/mcp/private";
            var now = DateTime.UtcNow;
            grant = await db.Table("mcpAuthorizations").Find(new Doc{{"kind","grant"},{"resource",resource},{"accessHash",Hash(value)},
                {"accessExpiresAt",new Doc("$gt",now)},{"expiresAt",new Doc("$gt",now)},{"revoked",new Doc("$ne",true)}}).FirstOrDefaultAsync();
            token = await OAuth.Connection(db, grant);
        }
        else token = await Claim(ctx, db, value, ctx.Header("X-MyScoutee-Client-Id"), admin ? "admin-client" : "integration");
        if (token == null) throw Reject(401);
        var u = await db.Table("users").Find(new Doc("userId", token["ownerUserId"])).FirstOrDefaultAsync();
        if (admin && !Admin(u)) throw Reject(403);
        if (!Active(u)) throw Reject(401);
        if (!admin && u.Text("workspaceGroupId") != "") throw Reject(403);
        var mode = Mode(u, token.Id(), mcp);
        if (mode == "blocked") throw Reject(403);
        var settings = admin || u.Text("accountUserId") != "" ? null
            : await ctx.RequestServices.GetRequiredService<Catalog>().Settings(db);
        u["admin"] = admin || settings.Flag("adminAccessEnabled") && settings.List("adminEmails").Contains(u.Text("email").ToLowerInvariant());
        return (u, mode, grant);
    }

    static async Task<IResult> Api(HttpContext ctx)
    {
        var (u, accessMode, grant) = await Access(ctx);
        var uid = u.Text("userId");
        var db = ctx.Db();
        var path = ctx.Request.Path.Value!;
        var read = accessMode is "read" or "full";
        var personal = !u.Flag("admin") && !u.Flag("operator");
        if (path.EndsWith("/connect"))
        {
            string[] operations = !read ? [] : u.Flag("admin") ? ["adminOverview"] : personal ? ["listChats", "chatDetails", "chatMessages", "listNotifications"] : [];
            return Results.Json(new { connected = true, maxBatchSize = 1000, profileId = uid, profileName = u.Text("name"), groupId = (string?)null, groupName = (string?)null, operations, inviteGroups = Array.Empty<string>(), accessMode });
        }
        if (path.Contains("/mcp/events")) return await Events.Handle(ctx, u, accessMode, grant);
        if (path.EndsWith("/overview"))
        {
            if (!u.Flag("admin") || !Admin(u) || !read && !ctx.Request.Path.StartsWithSegments("/admin-client")) throw Reject(403);
            Doc? row;
            try
            {
                row = await db.Table("chats").Find(new Doc { { "ownerUserId", uid }, { "unread", new Doc("$gt", 0) }, { "lastSenderId", new Doc("$ne", uid) } })
                    .Sort(new Doc("dateIso", -1)).Project<Doc>(new Doc("dateIso", 1)).FirstOrDefaultAsync();
            }
            catch (MongoException) { throw Reject(503); }
            var date = row?.GetValue("dateIso", BsonNull.Value);
            if (date is not (null or BsonNull or BsonString)) throw Reject(503);
            var act = u.Object("activities");
            return Results.Json(new { attention = new { unreadMessages = act.Object("chat").CountOf("all"), unreadVersion = (date as BsonString)?.Value ?? "", failedJobs = act.CountOf("adminJobs") } });
        }
        if (!read) throw Reject(403);
        if (!personal) throw Reject(403);
        var limit = ctx.Number("limit", 20);
        if (limit is < 1 or > 100) throw Reject(400);
        if (path.EndsWith("/notifications")) return Results.Json(await Inbox.Page(db, u, new Doc { { "limit", limit }, { "cursor", ctx.Param("cursor") }, { "unreadOnly", ctx.Param("unreadOnly") == "true" } }));
        if (ctx.Request.RouteValues["id"] is not string id) return Results.Json(await Chats.Listing(ctx, u, context: ctx.Param("context")));
        if (path.EndsWith("/messages")) return Results.Json(await Messages.History(ctx, u, id));
        return Results.Json(await Chats.ById(db, u, id));
    }

    public static void MapClients(this WebApplication app)
    {
        IntegrationSettings.Register(app);
        OAuth.Register(app);
        Func<HttpContext, Task<IResult>> api = Api;
        app.MapPost("/integrations/v1/connect", api);
        app.MapPost("/integrations/v1/mcp/events/subscribe", api);
        app.MapPost("/integrations/v1/mcp/events/unsubscribe", api);
        app.MapGet("/admin-client/v1/overview", api);
        foreach (var path in new[] { "chats", "chats/{id}", "chats/{id}/messages", "notifications", "query/admin/overview", "mcp/events" })
            app.MapGet("/integrations/v1/" + path, api);
    }
}
