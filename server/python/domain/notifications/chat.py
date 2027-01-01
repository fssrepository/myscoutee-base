import asyncio
import hashlib
import math
import os
from datetime import datetime
from urllib.parse import quote_plus
from uuid import uuid4

from base.common.bootstrap import db, is_demo, text
from bson import ObjectId
from pymongo import UpdateOne

def key(req, cid):
    return "activities:chat:presence:" + ("demo:" if is_demo(req) else "real:") + cid


async def presence(ws, cid, uid, connection, op):
    redis, room = ws.app.state.redis, key(ws, cid)
    member = f"{uid}:{connection}"
    if op == "leave":
        await redis.zrem(room, member)
        return
    now, _ = await redis.time()
    tx = redis.pipeline(transaction=True)
    tx.zremrangebyscore(room, "-inf", now)
    tx.zadd(room, {member: now + 90})
    tx.expire(room, 100)
    await tx.execute()


async def offline(req, cid, members):
    redis, room = req.app.state.redis, key(req, cid)
    now, _ = await redis.time()
    tx = redis.pipeline(transaction=True)
    tx.zremrangebyscore(room, "-inf", now)
    tx.zrange(room, 0, -1)
    _, sockets = await tx.execute()
    online = {entry[:-37].decode() for entry in sockets}
    return [uid for uid in members if uid not in online]


async def refresh(ws, cid, uid, connection):
    while True:
        await asyncio.sleep(30)
        await presence(ws, cid, uid, connection, "join")


def digest(value):
    return hashlib.sha256(value.encode()).hexdigest()


def devices(user):
    coords = user.get("locationCoordinates") or {}
    if not all(isinstance(coords.get(k), (float, int)) and math.isfinite(coords[k]) for k in ("latitude", "longitude")):
        return
    for d in user.get("devices") or []:
        if d.get("notificationsEnabled") is not True:
            continue
        token = text(d, "firebaseToken")
        if text(d, "huaweiToken"):
            token = "hms:" + text(d, "huaweiToken")
        elif token and d.get("platform") == "ios-native":
            token = "ios:" + token
        if token:
            yield text(d, "deviceId"), token


async def notify(req, cid, copies, v):
    sender = v["senderId"]
    members = {u for c in copies for u in (c["ownerUserId"], *(c.get("memberIds") or [])) if u and u != sender}
    if not members or v.get("senderGender") == "system":
        return
    ids = await offline(req, cid, members)
    if not ids:
        return
    database = db(req)
    settings = await delivery_settings(req, ids, sender=sender)
    ids = list(settings[1])
    if not ids:
        return
    brand = settings[0]
    name, content, mid, ts = v["senderName"], v["text"], v["id"], v["sentAtIso"]
    title = text(copies[0], "title") or name
    if not title or not content:
        labels = (await req.app.state.catalogs[database].load("en"))["data"]
        title = title or labels["notification.source.chat"]
        content = content or labels["chat.message"]
    raw = content.encode("utf-16-le")
    preview = content if len(raw) <= 280 else raw[:274].decode("utf-16-le", "replace") + "..."
    body = (name + ": " if name else "") + preview
    url = "/game?chatId=" + quote_plus(cid) + "&messageId=" + quote_plus(mid)
    logo = text(brand, "logoUrl")
    icon = v.get("senderImageUrl") or logo
    data = {
        "chatId": cid,
        "messageId": mid,
        "senderId": sender,
        "senderName": name,
        "chatTitle": title,
        "text": v["text"],
        "timestampMillis": str(int(datetime.fromisoformat(ts).timestamp() * 1000)),
        "notification_title_key": "notification.kind.chat-message.title",
        "notification_message_key": "notification.kind.chat-message.message",
        "productName": text(brand, "productName"),
        "productLogoUrl": logo,
        "productBrandingRevision": str(brand.get("revision") or 0),
        "type": "chat-message",
        "title": title,
        "body": body,
        "url": url,
        "tag": "chat-" + cid,
        "icon": icon,
        "badge": logo,
    }
    await store_alert(database, settings, ids, sender, cid, ts, data)


async def delivery_users(database, ids, sender, devices=True, session=None):
    fields = {"userId": 1, "blockedUserIds": 1, "accountUserId": 1}
    if devices:
        fields.update(devices=1, locationCoordinates=1)
    lookup = [*ids, sender] if sender else ids
    users = {u["userId"]: u async for u in database.users.find({"userId": {"$in": lookup}}, fields, session=session)}

    def blocked(uid):
        return {v.strip() for v in users.get(uid, {}).get("blockedUserIds") or [] if isinstance(v, str)}

    hidden = blocked(sender)
    return [users[uid] for uid in ids if uid in users and uid not in hidden and sender not in blocked(uid)]


async def delivery_settings(req, ids, session=None, sender=None):
    database = db(req)
    doc = (
        await database.deploymentConfigurations.find_one(
            {"_id": "deployment-configuration"}, {"branding": 1, "firebase.active": 1}, session=session
        )
        or {}
    )
    brand = doc.get("branding") or {}
    firebase = not is_demo(req) and (
        (doc.get("firebase") or {}).get("active") or os.getenv("FIREBASE_ENABLED") == "true"
    )
    huawei = (
        not is_demo(req)
        and os.getenv("HUAWEI_PUSH_CLIENT_ID", "").isdigit()
        and bool(os.getenv("HUAWEI_PUSH_CLIENT_SECRET"))
    )
    enabled = firebase or huawei
    profiles = await delivery_users(database, ids, sender, enabled, session) if sender or enabled else [{"userId": uid} for uid in ids]
    snapshot = {text(u, "accountUserId") or u["userId"]: {} for u in profiles}
    if enabled:
        missing = set(snapshot) - {u["userId"] for u in profiles}
        if missing:
            profiles.extend(await delivery_users(database, list(missing), sender, True, session))
        for u in profiles:
            if u["userId"] in snapshot:
                snapshot[u["userId"]] = {
                    k: digest(token) for k, token in devices(u) if (huawei if token.startswith("hms:") else firebase)
                }
    return brand, snapshot, firebase or huawei


async def notify_access(req, session, row, actor, peer):
    ids = [text(peer, "accountUserId") or peer["userId"]]
    settings = await delivery_settings(req, ids, session)
    brand = settings[0]
    logo = text(brand, "logoUrl")
    kind = "contact-chat-" + ("requested" if row["status"] == "pending" else row["status"])
    key = "notification.kind." + kind
    previous = str(row["version"] - 1) if row["version"] else "null"
    token = "contact-access:" + digest(row["_id"] + "@" + previous)
    space = text(peer, "workspaceGroupId")
    operation = "operation:" + digest(space + ":" + token if space else token)
    payload = {
        "type": kind, "entityType": "contact", "entityId": row["_id"], "recipientScope": "users",
        "notification_title_key": key + ".title", "notification_message_key": key + ".message",
        "senderUserId": actor, "contactUserId": actor, "requestVersion": str(row["version"]),
        "productName": text(brand, "productName"), "productLogoUrl": logo,
        "productBrandingRevision": str(brand.get("revision") or 0),
        "title": text(brand, "productName") or "MyScoutee", "body": key + ".message",
        "url": "/game", "icon": logo, "badge": logo, "tag": kind + "-" + row["_id"],
    }
    if space:
        payload["workspaceGroupId"] = space
    ts = row.get("decidedAtIso") or row["requestedAtIso"]
    await store_alert(db(req), settings, ids, actor, row["_id"], ts, payload, session, operation)


async def store_alert(database, settings, ids, sender, cid, ts, data, session=None, operation=None):
    _, snapshot, enabled = settings
    title, body, url = data["title"], data["body"], data["url"]
    entity, icon, logo = data.get("entityType", "chat"), data["icon"], data["badge"]
    hashed = digest("\n".join(k + "=" + v for k, v in sorted(data.items())))
    common = {
        "payload": data,
        "entityType": entity,
        "entityId": cid,
        "title": title,
        "createdDate": ts,
        "updatedDate": ts,
        "createdUser": sender,
        "updatedUser": sender,
    }
    outbox_id = operation or ObjectId()
    sync = operation or str(uuid4())
    await database.notificationOutbox.insert_one(
        {
            **common,
            "_id": outbox_id,
            "syncKey": sync,
            "notificationType": data["type"],
            "recipientScope": data.get("recipientScope", "chat-members"),
            "recipientUserIds": ids,
            "deliveryStrategy": "multicast" if len(ids) >= 3 else "direct",
            "firebaseDevices": snapshot,
            "firebaseDeliveryRequested": bool(enabled),
            "body": body,
            "clickUrl": url,
            "iconUrl": icon,
            "badgeUrl": logo,
            "tag": data["tag"],
            "payloadHash": hashed,
            "collapseKey": operation or "chat-message:chat:" + cid + ":chat-members:" + hashed,
            "status": "pending",
            "pendingCounterTracked": True,
            "retryCount": 0,
            "nextRetryAt": ts,
            "tokenSuccessCount": 0,
            "tokenFailureCount": 0,
        }, session=session,
    )
    common.pop("entityType")
    common.pop("entityId")
    await database.userNotifications.bulk_write(
        [
            UpdateOne(
                {"syncKey": sync + ":" + uid},
                {
                    "$setOnInsert": {
                        **common,
                        "outboxId": str(outbox_id),
                        "recipientUserId": uid,
                        "kind": data["type"],
                        "category": "chat",
                        "message": body,
                        "sourceType": entity,
                        "sourceId": cid,
                        "actionPath": url,
                        "senderUserId": sender,
                        "revision": 1,
                        "occurrenceCount": 1,
                    }
                },
                upsert=True,
            )
            for uid in ids
        ],
        ordered=False, session=session,
    )
    await database.users.update_many({"userId": {"$in": ids}}, {"$inc": {"activities.notifications": 1}}, session=session)
