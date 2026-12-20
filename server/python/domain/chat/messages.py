import json
import time
import uuid

from base.common.bootstrap import db, is_demo, name_uuid, strings, text
from base.domain.access.policy import authorize, chat_actions
from base.domain.accounts.session import body, identify, now
from base.domain.notifications.chat import notify
from base.domain.notifications.inbox import unread
from pymongo import UpdateOne
from pymongo.errors import DuplicateKeyError
from starlette.exceptions import HTTPException
from starlette.responses import JSONResponse
from starlette.routing import Route

from .chats import approved_pair, avatar, bounds, fetch, page, profiles, require

stream = "activities:chat:messages"
order = [("sentAtIso", -1), ("id", -1)]


async def publish(req, event):
    redis = req.app.state.redis
    await redis.xadd(
        stream,
        {"payload": json.dumps(event), "demo": str(is_demo(req)).lower()},
        minid=str(int(time.time() * 1000) - 2592000000) + "-0",
        approximate=True,
    )


def icon(record, people):
    uid = text(record, "id")
    user = people.get(uid)
    deleted = uid and (not user or user.get("status") == "D" or user.get("profileStatus") == "deleted")
    return {
        "id": uid,
        "initials": "DU" if deleted else text(record, "initials"),
        "gender": "deleted" if deleted else text(record, "gender") or "man",
        "imageUrl": "" if deleted else next(iter((user or {}).get("images") or []), ""),
    }


async def project(database, rows, uid):
    people = await profiles(
        database,
        {a["id"] for r in rows for a in [r.get("senderAvatar"), *(r.get("readBy") or [])] if a and a.get("id")},
    )
    items = []
    for r in rows:
        sender = icon(r.get("senderAvatar") or {}, people)
        deleted = bool(r.get("deletedAtIso"))
        content = {} if deleted else r
        items.append(
            {
                **strings(r, "id clientId sentAtIso deletedAtIso deletedByUserId deletedByName"),
                **strings(content, "text editedAtIso pinnedAtIso pinnedByUserId"),
                "senderId": sender["id"],
                "senderName": "Deleted user" if sender["gender"] == "deleted" else text(r, "sender"),
                "senderInitials": sender["initials"],
                "senderGender": sender["gender"],
                "senderImageUrl": sender["imageUrl"],
                "mine": sender["id"] == uid,
                "readBy": [icon(a, people) for a in content.get("readBy") or []],
                "replyTo": content.get("replyTo"),
                "reactions": content.get("reactions") or [],
                "attachments": content.get("attachments") or [],
            }
        )
    return items


def increments(chat, delta):
    inc = {"activities.chats": delta, "activities.chat.all": delta}
    if chat.get("channelType") == "contact":
        inc["activities.chat.contacts"] = delta
    elif chat.get("channelType") in ("appSupport", "supportCase"):
        inc["activities.chat.appSupport"] = delta
    return inc


async def mark(req, user, chat, rows, whole, target=""):
    database, uid, cid = db(req), user["userId"], chat["id"]
    reader, ts = avatar(user), now()
    ids = [
        r["id"]
        for r in rows
        if (not target or target == r["id"])
        and not r.get("deletedAtIso")
        and (r.get("senderAvatar") or {}).get("id") != uid
        and uid not in (r.get("messageReadByUserIds") or [])
    ]
    if not ids and not whole:
        return None
    match = {
        "chatId": cid,
        "senderAvatar.id": {"$ne": uid},
        "messageReadByUserIds": {"$ne": uid},
        "deletedAtIso": {"$in": [None, ""]},
    }
    alerts = {"recipientUserId": uid, "kind": "chat-message", "sourceType": "chat", "sourceId": cid, "readAtIso": None}
    if not whole:
        match["id"] = alerts["payload.messageId"] = {"$in": ids}
    seen = await database.chatMessages.update_many(
        match, {"$addToSet": {"readBy": reader, "messageReadByUserIds": uid}}
    )
    changed = await database.userNotifications.update_many(
        alerts,
        [
            {
                "$set": {
                    "readAtIso": ts,
                    "updatedDate": ts,
                    "updatedUser": {"$literal": uid},
                    "revision": {"$add": [{"$ifNull": ["$revision", 1]}, 1]},
                }
            }
        ],
    )
    counts = {"activities.notifications": -changed.modified_count} if changed.modified_count else {}
    remaining = 0 if whole else {"$max": [0, {"$subtract": ["$unread", seen.modified_count]}]}
    previous = await database.chats.find_one_and_update(
        {"ownerUserId": uid, "id": cid, "unread": {"$gt": 0}},
        [{"$set": {"unread": remaining, "revision": {"$add": [{"$max": [1, "$revision"]}, 1]}}}],
    )
    left = 0
    if previous:
        before = previous["unread"]
        left = 0 if whole else max(0, before - seen.modified_count)
        counts.update(increments(chat, left - before))
    if counts:
        await database.users.update_one({"userId": uid}, {"$inc": counts})
    if not seen.modified_count and not previous:
        return None
    for r in rows:
        if r["id"] in ids:
            r.setdefault("readBy", []).append(reader)
    image = next(iter(user.get("images") or []), "")
    if ids:
        await publish(
            req,
            {
                "type": "read",
                "chatId": cid,
                "senderId": uid,
                "senderInitials": reader["initials"],
                "senderGender": reader["gender"],
                "senderImageUrl": image,
                "messageIds": ids,
                "readAtIso": ts,
                "unread": left,
            },
        )
    return {
        "userId": uid,
        "userInitials": reader["initials"],
        "userGender": reader["gender"],
        "userImageUrl": image,
        "messageIds": ids,
        "readAtIso": ts,
        "unread": left,
    }


async def messages(req, user, cid, q, reading, database=None):
    database, uid = db(req) if database is None else database, user["userId"]
    chat, _ = await require(database, user, cid)
    start, size = bounds(q, 20)
    target = text(q, "targetMessageId")
    collection = database.chatMessages
    if target:
        item = await collection.find_one({"chatId": cid, "id": target}, {"sentAtIso": 1})
        if not item:
            raise HTTPException(404)
        if not q.get("cursor"):
            date = item["sentAtIso"]
            newer = await collection.count_documents(
                {"chatId": cid, "$or": [{"sentAtIso": {"$gt": date}}, {"sentAtIso": date, "id": {"$gt": target}}]}
            )
            start = newer // size * size
    rows, total = await fetch(collection, {"chatId": cid}, order, start, size)
    read = await mark(req, user, chat, rows, start == 0 and not target, target) if rows and reading else None
    return {
        **page(await project(database, rows, uid), start, total),
        "read": read,
        "notificationUnread": await unread(database, uid),
    }


async def write(req, user, cid, data, action="send", key="", client=""):
    database, uid = db(req), user["userId"]
    chat, copies = await require(database, user, cid)
    await authorize(database, chat_actions.get(action), uid, uid, cid, actorCanAccessChat=True)
    if req.query_params.get("userId", uid) != uid:
        raise HTTPException(403)
    ts, content = now(), text(data, "text")
    attachments = data.get("attachments") or []
    if (
        not isinstance(attachments, list)
        or not content
        and (action == "edit" or (action == "send" and not attachments))
    ):
        raise HTTPException(400)
    rows = database.chatMessages
    if action == "send":
        members = chat.get("memberIds") or []
        if chat.get("channelType") == "contact" and len(members) == 2:
            await approved_pair(database, members)
        if client:
            key = name_uuid(uid + "\n" + client)
        else:
            key = str(uuid.uuid4())
        msg = {
            "_id": f"chat-message:{cid}:{key}",
            "chatId": cid,
            "id": key,
            "clientId": client,
            "sender": user["name"],
            "senderAvatar": avatar(user),
            "text": content,
            "sentAtIso": ts,
            "mine": False,
            "replyTo": data.get("replyTo"),
            "reactions": [],
            "readBy": [],
            "attachments": attachments,
            "messageSenderUserIds": [uid],
            "messageReadByUserIds": [],
        }
        try:
            await rows.insert_one(msg)
        except DuplicateKeyError:
            saved = await rows.find_one({"_id": msg["_id"], "senderAvatar.id": uid})
            if not saved:
                raise HTTPException(409)
            return (await project(database, [saved], uid))[0]
    else:
        msg = await rows.find_one({"chatId": cid, "id": key})
        if not msg:
            raise HTTPException(404)
        if action in ("edit", "delete") and msg.get("senderAvatar", {}).get("id") != uid:
            raise HTTPException(403)
        if msg.get("deletedAtIso") and action in ("edit", "attachments"):
            raise HTTPException(400)
        if action == "edit":
            change = {"text": content, "editedAtIso": ts}
        elif action == "delete":
            change = {
                "text": "",
                "deletedAtIso": ts,
                "deletedByUserId": uid,
                "deletedByName": user["name"],
                "attachments": [],
                "replyTo": None,
                "editedAtIso": "",
                "pinnedAtIso": "",
                "pinnedByUserId": "",
            }
        elif action == "pin":
            change = {
                "pinnedAtIso": ts if data.get("pinned") else "",
                "pinnedByUserId": uid if data.get("pinned") else "",
            }
        elif action == "attachments":
            change = {"attachments": attachments}
        elif action == "reaction":
            reactions = [r for r in msg.get("reactions") or [] if r.get("userId") != uid]
            if text(data, "emoji"):
                reactions.append(
                    {
                        "userId": uid,
                        "userName": user["name"],
                        "userInitials": text(user, "initials"),
                        "userGender": text(user, "gender"),
                        "emoji": text(data, "emoji"),
                        "reactedAtIso": ts,
                    }
                )
            change = {"reactions": reactions}
        else:
            raise HTTPException(404)
        await rows.update_one({"_id": msg["_id"]}, {"$set": change})
        msg.update(change)
    latest = msg if action == "send" else await rows.find_one({"chatId": cid}, sort=order)
    summary = {
        "lastMessage": text(latest, "text"),
        "lastSenderId": (latest.get("senderAvatar") or {}).get("id"),
        "dateIso": latest["sentAtIso"],
    }
    changes, updates = [], []
    for copy in copies:
        sender = copy["ownerUserId"] == uid
        update = {"$set": summary.copy(), "$inc": {"revision": 1}}
        if action == "send":
            if sender:
                update["$set"]["unread"] = 0
            else:
                update["$inc"]["unread"] = 1
            delta = -(copy.get("unread") or 0) if sender else 1
            if delta:
                changes.append(UpdateOne({"userId": copy["ownerUserId"]}, {"$inc": increments(copy, delta)}))
        updates.append(UpdateOne({"_id": copy["_id"]}, update))
    if updates:
        await database.chats.bulk_write(updates, ordered=False)
    if changes:
        await database.users.bulk_write(changes, ordered=False)
    view = (await project(database, [msg], uid))[0]
    if action == "send":
        await notify(req, cid, copies, view)
    await publish(req, {**view, "type": "message", "chatId": cid})
    return view


async def handle(req):
    user, cid = await identify(req), req.path_params["chat_id"]
    if req.method == "GET":
        if "userId" not in req.query_params:
            raise HTTPException(400)
        return JSONResponse(await messages(req, user, cid, req.query_params, True))
    action = req.path_params.get("action", "send")
    data = {} if action == "delete" else await body(req)
    return JSONResponse(await write(req, user, cid, data, action, req.path_params.get("id", "")))


routes = [
    Route("/activities/chats/{chat_id}/messages", handle, methods=["GET", "POST"]),
    Route("/activities/chats/{chat_id}/messages/{id}/{action}", handle, methods=["POST"]),
]
