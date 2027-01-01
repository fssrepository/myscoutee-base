import base64
import re
from functools import wraps

from base.common.bootstrap import db, integer, strings, text
from base.domain.accounts.session import body, decode, identify, now
from base.domain.chat.preview import chat_date
from bson import ObjectId
from pymongo import ReturnDocument
from pymongo.errors import PyMongoError
from starlette.exceptions import HTTPException
from starlette.responses import JSONResponse
from starlette.routing import Route


def key(value):
    return ObjectId(value) if ObjectId.is_valid(value) else value


async def unread(database, uid, session=None):
    return await database.userNotifications.count_documents(
        {"recipientUserId": uid, "readAtIso": None, "hiddenByBlock": {"$ne": True}}, session=session
    )


async def records(database, rows):
    ids = {uid for r in rows if (uid := text(r, "senderUserId"))}
    profiles = {}
    if ids:
        profiles = {
            u["userId"]: u
            async for u in database.users.find({"userId": {"$in": list(ids)}}, {"userId": 1, "name": 1, "images": 1})
        }
    result = []
    for r in rows:
        sender_id = text(r, "senderUserId")
        sender = profiles.get(sender_id, {})
        avatar = next((s.strip() for s in sender.get("images") or [] if s and s.strip()), None)
        payload = r.get("payload") or {}
        result.append(
            {
                **strings(r, "recipientUserId kind category title message actionPath sourceType sourceId"),
                "id": str(r["_id"]),
                "createdAtIso": text(r, "createdDate"),
                "readAtIso": text(r, "readAtIso") or None,
                "senderUserId": sender_id or None,
                "senderName": text(sender, "name") or text(payload, "senderName") or None,
                "senderAvatarUrl": avatar or text(payload, "senderAvatarUrl") or None,
                "payload": payload,
                "occurrenceCount": max(1, r.get("occurrenceCount") or 0),
                "revision": max(1, r.get("revision") or 0),
            }
        )
    return result


def authenticated(handle):
    @wraps(handle)
    async def dispatch(req):
        try:
            user = await identify(req)
            if not text(user, "userId"):
                raise HTTPException(401)
            return await handle(req, user)
        except PyMongoError as error:
            raise HTTPException(503) from error

    return dispatch


@authenticated
async def inbox(req, u):
    return await page(db(req), u, await body(req, allow_null=True) if req.method == "POST" else req.query_params, req.method == "POST")


def notification_bucket(value):
    bucket = value.strip().lower() or "new"
    if bucket not in ("new", "all"):
        raise HTTPException(400)
    return bucket


def sync_window(q):
    def check_strings(obj, fields):
        if not isinstance(obj, dict) or any(obj.get(k) is not None and not isinstance(obj[k], str) for k in fields):
            raise HTTPException(400)

    check_strings(q, ("workspace", "bucket"))
    if q.get("loadedTail") is not None:
        check_strings(q["loadedTail"], ("id", "createdAtIso"))
    if q.get("limit") is not None and type(q["limit"]) is not int:
        raise HTTPException(400)
    items = q.get("knownItems")
    if items is not None and not isinstance(items, list):
        raise HTTPException(400)
    revisions = {}
    size = 0
    for item in items or []:
        if item is None:
            continue
        check_strings(item, ("id",))
        revision = item.get("revision")
        if revision is not None and (type(revision) is not int or not -(2**63) <= revision < 2**63):
            raise HTTPException(400)
        if uid := text(item, "id"):
            size += 1
            if size > 500:
                raise HTTPException(400)
            revisions[uid] = max(1, revision or 1)
    return size, revisions


async def page(database, user, q, sync=False):
    uid = user["userId"]
    bucket, workspace = notification_bucket(text(q, "bucket")), text(q, "workspace")
    limit = min(50, max(1, integer(str(q["limit"]) if q.get("limit") is not None else "", 20)))
    rows = database.userNotifications
    query = {"hiddenByBlock": {"$ne": True}, "recipientUserId": uid}
    if bucket == "new":
        query["readAtIso"] = None
    if workspace and workspace != "all":
        query["payload.workspaceGroupId"] = None if workspace == "main" else workspace
    tail = q.get("loadedTail") or {} if sync else {}
    known_count, revisions = sync_window(q) if sync else (0, {})
    cached = {}
    if revisions:
        visible = {"recipientUserId": uid, "hiddenByBlock": {"$ne": True}, "_id": {"$in": [key(i) for i in revisions]}}
        cached = {str(r["_id"]): r async for r in rows.find(visible)}
    cursor = "" if sync else text(q, "cursor")
    if cursor:
        if not re.fullmatch(r"[a-zA-Z0-9_-]+=*", cursor):
            raise HTTPException(400)
        try:
            kind, date, last = decode(cursor.rstrip("=")).split("\n")
        except ValueError as error:
            raise HTTPException(400) from error
        if bucket != notification_bucket(kind) or not last.strip() or not chat_date(date, require_zone=True):
            raise HTTPException(400)
        tail = {"createdAtIso": date, "id": last.strip()}
    total = await rows.count_documents(query)
    count = total if bucket == "new" and "payload.workspaceGroupId" not in query else await unread(database, uid)
    result = {
        "total": total,
        "unreadCount": min(2147483647, count),
        "muted": (user.get("notificationPreferences") or {}).get("muted") is True,
    }
    match = query.copy()
    date, last = text(tail, "createdAtIso"), text(tail, "id")
    if date and last:
        match["$or"] = [
            {"createdDate": {"$gt" if sync else "$lt": date}},
            {"createdDate": date, "_id": {"$gte" if sync else "$lt": key(last)}},
        ]
    size = min(500, known_count + limit) if sync else limit + 1
    loaded = await rows.find(match).sort([("createdDate", -1), ("_id", -1)]).limit(size).to_list()
    if sync:
        removed = []
        changed = {}

        def add(row):
            rid = str(row["_id"])
            if revisions.get(rid) != max(1, row.get("revision") or 1):
                changed[rid] = row

        for rid in revisions:
            row = cached.get(rid)
            group = text((row or {}).get("payload") or {}, "workspaceGroupId")
            moved = workspace not in ("", "all") and group != ("" if workspace == "main" else workspace)
            if not row or moved or (bucket == "new" and text(row, "readAtIso")):
                removed.append(rid)
            else:
                add(row)
        for row in loaded:
            add(row)
        result["removedIds"] = removed
        result["upserts"] = await records(database, changed.values())
    else:
        cursor = None
        if len(loaded) > limit:
            loaded.pop()
            edge = loaded[-1]
            raw = f"{bucket}\n{edge['createdDate']}\n{edge['_id']}"
            cursor = base64.urlsafe_b64encode(raw.encode()).decode().rstrip("=")
        result.update(nextCursor=cursor, records=await records(database, loaded))
    return JSONResponse(result)


@authenticated
async def read(req, user):
    uid = user["userId"]
    notification_id = text(req.path_params, "id")
    if not notification_id:
        raise HTTPException(400)
    database = db(req)
    query = {"hiddenByBlock": {"$ne": True}, "recipientUserId": uid, "_id": key(notification_id)}
    ts = now()
    update = [
        {
            "$set": {
                "updatedUser": {"$literal": uid},
                "readAtIso": ts,
                "updatedDate": ts,
                "revision": {"$add": [{"$ifNull": ["$revision", 1]}, 1]},
            }
        }
    ]
    row = await database.userNotifications.find_one_and_update(
        {**query, "readAtIso": None}, update, return_document=ReturnDocument.AFTER
    )
    if row:
        await database.users.update_one({"userId": uid}, {"$inc": {"activities.notifications": -1}})
    else:
        row = await database.userNotifications.find_one(query)
        if not row:
            raise HTTPException(404)
    count = min(2147483647, await unread(database, uid))
    return JSONResponse({"notification": (await records(database, [row]))[0], "unreadCount": count})


@authenticated
async def preferences(req, user):
    uid = user["userId"]
    muted = (await body(req)).get("muted")
    if not isinstance(muted, bool):
        raise HTTPException(400)
    await db(req).users.update_one({"userId": uid}, {"$set": {"notificationPreferences.muted": muted}})
    return JSONResponse({"muted": muted})


routes = [
    Route("/notifications", inbox),
    Route("/notifications/sync", inbox, methods=["POST"]),
    Route("/notifications/{id}/read", read, methods=["POST"]),
    Route("/notifications/preferences", preferences, methods=["PUT"]),
]

async def hide_sender(database, session, recipient, sender, hidden):
    update = {"$set": {"hiddenByBlock": True}} if hidden else {"$unset": {"hiddenByBlock": ""}}
    changed = await database.userNotifications.update_many(
        {"recipientUserId": recipient, "senderUserId": sender}, update, session=session
    )
    if changed.matched_count:
        count = await unread(database, recipient, session)
        await database.users.update_one({"userId": recipient}, {"$set": {"activities.notifications": count}}, session=session)
