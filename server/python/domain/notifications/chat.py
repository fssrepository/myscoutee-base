import asyncio
import hashlib
import math
import os
import re
from datetime import datetime, timedelta, timezone
from urllib.parse import quote_plus
from uuid import uuid4

from base.domain.accounts.devices import destination
from base.domain.chat.preview import chat_date
from base.domain.platform.credentials import firebase_enabled
from base.common.bootstrap import db, is_demo, text
from bson import ObjectId
from pymongo import ReturnDocument, UpdateOne

from .jobs import stamp


def option(key, fallback, low=-2147483648, high=2147483647, prefix="NOTIFICATIONS_OUTBOX_"):
    raw = os.getenv(prefix + key, "")
    if not re.fullmatch(r"[+-]?[0-9]{1,10}", raw):
        return fallback
    n = int(raw)
    return n if low <= n <= high else fallback


def parameter(key, fallback, low, high):
    return option(key, min(high, max(low, fallback)), low, high, "MYSCOUTEE_NOTIFICATIONS_")


def key(demo, cid):
    return "activities:chat:presence:" + ("demo:" if demo else "real:") + cid


async def presence(ws, cid, uid, connection, op):
    redis, room = ws.app.state.redis, key(is_demo(ws), cid)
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
    return await offline_members(req.app.state.redis, is_demo(req), cid, members)


async def offline_members(redis, demo, cid, members):
    room = key(demo, cid)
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
    if not isinstance(coords, dict) or not all(
        isinstance(value, (float, int)) and not isinstance(value, bool) and math.isfinite(value)
        for value in (coords.get("latitude"), coords.get("longitude"))
    ):
        return
    for d in user.get("devices") or []:
        if not isinstance(d, dict) or d.get("notificationsEnabled") is not True:
            continue
        token = destination(d)
        if token and text(d, "platform") == "ios-native":
            token = "ios:" + token
        if token:
            yield text(d, "deviceId"), token


def notification_brand(brand):
    return {
        "productName": text(brand, "productName"),
        "productLogoUrl": text(brand, "logoUrl"),
        "productBrandingRevision": str(max(0, brand.get("revision") or 0)),
    }


def huawei_credentials():
    app = os.getenv("HUAWEI_PUSH_CLIENT_ID", "").strip()
    secret = os.getenv("HUAWEI_PUSH_CLIENT_SECRET", "").strip()
    return (app, secret) if app.isascii() and app.isdigit() and secret else None


def delivery_devices(user, firebase, huawei):
    return {
        key: digest(token)
        for key, token in devices(user)
        if key and (huawei if token.startswith("hms:") else firebase)
    }


async def notify(req, cid, copies, v):
    sender = text(v, "senderId")
    if text(v, "senderGender").lower() == "system":
        return
    members = {uid.strip() for room in copies for uid in (room.get("ownerUserId"), *(room.get("memberIds") or []))
               if isinstance(uid, str) and uid.strip() and uid.strip() != sender}
    if not members:
        return
    ids = await offline(req, cid, members)
    if not ids:
        return
    database = db(req)
    settings = await delivery_settings(req, ids, sender=sender)
    ids = list(settings[1])
    if not ids:
        return
    brand, _, _, space = settings
    name, content, mid, ts = (text(v, field) for field in ("senderName", "text", "id", "sentAtIso"))
    title = text(copies[0], "title") or name or "Chat"
    raw = content.encode("utf-16-le")
    preview = content if len(raw) <= 280 else raw[:274].decode("utf-16-le", "replace") + "..."
    if preview:
        body = f"{name}: {preview}" if name else preview
    else:
        body = f"{name} sent a message." if name else "New chat message"
    url = "/game?chatId=" + quote_plus(cid) + "&messageId=" + quote_plus(mid)
    logo = text(brand, "logoUrl")
    icon = text(v, "senderImageUrl") or logo
    data = {
        "chatId": cid,
        "messageId": mid,
        "senderId": sender,
        "senderName": name,
        "chatTitle": title,
        "text": content,
        "notification_title_key": "notification.kind.chat-message.title",
        "notification_message_key": "notification.kind.chat-message.message",
        **notification_brand(brand),
        "type": "chat-message",
        "title": title,
        "body": body,
        "url": url,
        "tag": "chat-" + cid,
        "icon": icon,
        "badge": logo,
    }
    if space:
        data["workspaceGroupId"] = space
    if parsed := chat_date(ts, require_zone=True):
        delta = parsed[0] - datetime(1970, 1, 1, tzinfo=timezone.utc)
        millis = (delta.days * 86400 + delta.seconds) * 1000 + delta.microseconds // 1000
        if millis > 0:
            data["timestampMillis"] = str(millis)
    await store_alert(database, settings, ids, sender, cid, stamp(datetime.now(timezone.utc)), data)


async def delivery_users(database, ids, sender, devices=True, session=None):
    fields = {"userId": 1, "blockedUserIds": 1, "accountUserId": 1, "workspaceGroupId": 1}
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
        (doc.get("firebase") or {}).get("active") is True or firebase_enabled()
    )
    huawei = not is_demo(req) and huawei_credentials() is not None
    enabled = firebase or huawei
    profiles = await delivery_users(database, ids, sender, enabled, session) if sender or enabled else [{"userId": uid} for uid in ids]
    spaces = {space for u in profiles if (space := text(u, "workspaceGroupId"))}
    snapshot = {text(u, "accountUserId") or u["userId"]: {} for u in profiles}
    if enabled:
        missing = set(snapshot) - {u["userId"] for u in profiles}
        if missing:
            profiles.extend(await delivery_users(database, list(missing), sender, True, session))
        for u in profiles:
            if u["userId"] in snapshot:
                snapshot[u["userId"]] = delivery_devices(u, firebase, huawei)
    return brand, snapshot, firebase or huawei, spaces.pop() if len(spaces) == 1 else ""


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
        **notification_brand(brand),
        "title": text(brand, "productName") or "MyScoutee", "body": key + ".message",
        "url": "/game", "icon": logo, "badge": logo, "tag": kind + "-" + row["_id"],
    }
    if space:
        payload["workspaceGroupId"] = space
    ts = row.get("decidedAtIso") or row["requestedAtIso"]
    await store_alert(db(req), settings, ids, actor, row["_id"], ts, payload, session, operation)


async def merge_pending(rows, collapse, threshold, ids, snapshot, sender, now):
    window = parameter("COLLAPSE_WINDOW_SECONDS", 300, 0, 86400)
    since = stamp(datetime.fromisoformat(now) - timedelta(seconds=window))
    old = await rows.find_one(
        {"collapseKey": collapse, "status": "pending", "createdDate": {"$gte": since}}, sort=[("createdDate", 1)]
    )
    if not old:
        return None
    fields = {
        "updatedDate": now, "updatedUser": {"$literal": sender}, "nextRetryAt": old.get("nextRetryAt") or now,
        "pendingCounterTracked": True,
        "recipientUserIds": {"$setUnion": [{"$ifNull": ["$recipientUserIds", []]}, {"$literal": ids}]},
    }
    if old.get("firebaseDeliveryRequested") is not None:
        extra = snapshot.copy()
        for uid in old.get("recipientUserIds") or []:
            extra.pop(uid, None)
        fields["firebaseDevices"] = {"$mergeObjects": [{"$literal": extra}, {"$ifNull": ["$firebaseDevices", {}]}]}
    stages = [{"$set": fields}]
    if old.get("deliveryStrategy") != "topic":
        strategy = {"$cond": [{"$gte": [{"$size": "$recipientUserIds"}, threshold]}, "multicast", "direct"]}
        stages.append({"$set": {"deliveryStrategy": strategy}})
    return await rows.find_one_and_update(
        {"_id": old["_id"], "status": "pending"}, stages, return_document=ReturnDocument.AFTER
    )


async def store_alert(database, settings, ids, sender, cid, ts, data, session=None, operation=None):
    _, snapshot, enabled, _ = settings
    if space := data.get("workspaceGroupId"):
        separator = "&" if "?" in data["url"] else "?"
        data["url"] += separator + "workspaceGroupId=" + quote_plus(space)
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
    threshold = parameter("MULTICAST_THRESHOLD", 3, 1, 1000)
    collapse = operation or "chat-message:chat:" + cid + ":chat-members:" + hashed
    merged = None if operation else await merge_pending(database.notificationOutbox, collapse, threshold, ids, snapshot, sender, ts)
    if merged:
        outbox_id = merged["_id"]
        sync = merged.get("syncKey") or str(outbox_id)
    else:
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
                "deliveryStrategy": "multicast" if len(ids) >= threshold else "direct",
                "firebaseDevices": snapshot,
                "firebaseDeliveryRequested": bool(enabled),
                "body": body,
                "clickUrl": url,
                "iconUrl": icon,
                "badgeUrl": logo,
                "tag": data["tag"],
                "payloadHash": hashed,
                "collapseKey": collapse,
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
    result = await database.userNotifications.bulk_write(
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
    added = [ids[index] for index in result.upserted_ids] if merged else ids
    if added:
        await database.users.update_many({"userId": {"$in": added}}, {"$inc": {"activities.notifications": 1}}, session=session)
