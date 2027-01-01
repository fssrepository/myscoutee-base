from base.common.bootstrap import db, integer, text
from base.domain.accounts.profile import activity_count
from pymongo.errors import PyMongoError
from base.domain.chat.chats import chat_by_id, listing
from base.domain.chat.messages import messages
from base.domain.notifications.inbox import page
from starlette.exceptions import HTTPException
from starlette.responses import JSONResponse
from starlette.routing import Route

from . import events, oauth, settings


async def access(req):
    auth = req.headers.get("authorization", "")
    if not auth.lower().startswith("bearer "):
        raise HTTPException(401)
    value = auth[7:].strip()
    admin_path = req.url.path.startswith("/admin-client/")
    mcp = value.startswith("mca_")
    if mcp:
        if admin_path:
            raise HTTPException(401)
        database = settings.realm(req)
        _, origin = await settings.endpoint(database)
        ts = settings.utc()
        grant = await database.mcpAuthorizations.find_one(
            {
                "kind": "grant",
                "resource": origin + "/mcp/private",
                "accessHash": settings.digest(value),
                "accessExpiresAt": {"$gt": ts},
                "expiresAt": {"$gt": ts},
                "revoked": {"$ne": True},
            }
        )
        token = await oauth.connection(database, grant)
    else:
        database = db(req)
        token = await settings.claim(
            req,
            database,
            value,
            req.headers.get("x-myscoutee-client-id", ""),
            "admin-client" if admin_path else "integration",
        )
    if not token:
        raise HTTPException(401)
    u = await database.users.find_one({"userId": token["ownerUserId"]})
    if admin_path and not settings.admin(u):
        raise HTTPException(403)
    if not settings.active(u):
        raise HTTPException(401)
    if not admin_path and text(u, "workspaceGroupId"):
        raise HTTPException(403)
    mode = settings.mode(u, token["_id"], mcp)
    if mode == "blocked":
        raise HTTPException(403)
    cfg = {} if admin_path or text(u, "accountUserId") else await req.app.state.catalogs[database].settings()
    u["admin"] = admin_path or (
        cfg.get("adminAccessEnabled") and text(u, "email").lower() in cfg.get("adminEmails", [])
    )
    return database, u, mode, grant if mcp else None


async def api(req):
    database, u, mode, grant = await access(req)
    uid = u["userId"]
    path = req.url.path
    readable = mode in ("read", "full")
    personal = not u["admin"] and not u.get("operator")
    if path.endswith("/connect"):
        ops = []
        if readable:
            if u["admin"]:
                ops = ["adminOverview"]
            elif personal:
                ops = ["listChats", "chatDetails", "chatMessages", "listNotifications"]
        return JSONResponse(
            {
                "connected": True,
                "maxBatchSize": 1000,
                "profileId": uid,
                "profileName": u["name"],
                "groupId": None,
                "groupName": None,
                "operations": ops,
                "inviteGroups": [],
                "accessMode": mode,
            }
        )
    if "/mcp/events" in path:
        return JSONResponse(await events.handle(req, database, u, mode, grant))
    if path.endswith("/overview"):
        if not u["admin"] or not settings.admin(u) or (not readable and not path.startswith("/admin-client/")):
            raise HTTPException(403)
        try:
            row = await database.chats.find_one(
                {"ownerUserId": uid, "unread": {"$gt": 0}, "lastSenderId": {"$ne": uid}},
                {"dateIso": 1},
                sort=[("dateIso", -1)],
            )
        except PyMongoError as error:
            raise HTTPException(503) from error
        version = (row or {}).get("dateIso")
        if version is not None and not isinstance(version, str):
            raise HTTPException(503)
        activity = u.get("activities")
        activity = activity if isinstance(activity, dict) else {}
        chat = activity.get("chat")
        return JSONResponse(
            {
                "attention": {
                    "unreadMessages": activity_count(chat.get("all") if isinstance(chat, dict) else None),
                    "unreadVersion": version or "",
                    "failedJobs": activity_count(activity.get("adminJobs")),
                }
            }
        )
    if not readable:
        raise HTTPException(403)
    if not personal:
        raise HTTPException(403)
    q = req.query_params
    if not 1 <= integer(q.get("limit"), 20) <= 100:
        raise HTTPException(400)
    if path.endswith("/notifications"):
        return await page(database, u, q)
    cid = req.path_params.get("id")
    if not cid:
        return JSONResponse(
            await listing(
                database,
                u,
                {"contextFilter": q.get("context"), "cursor": q.get("cursor"), "limit": q.get("limit", "20")},
            )
        )
    if path.endswith("/messages"):
        return JSONResponse(await messages(req, u, cid, q, False, database))
    return await chat_by_id(database, u, cid)


routes = [
    *settings.routes,
    *oauth.routes,
    Route("/integrations/v1/mcp/events/subscribe", api, methods=["POST"]),
    Route("/integrations/v1/mcp/events/unsubscribe", api, methods=["POST"]),
    Route("/integrations/v1/connect", api, methods=["POST"]),
    Route("/admin-client/v1/overview", api),
    *[
        Route("/integrations/v1/" + path, api)
        for path in (
            "chats",
            "chats/{id}",
            "chats/{id}/messages",
            "notifications",
            "query/admin/overview",
            "mcp/events",
        )
    ],
]
