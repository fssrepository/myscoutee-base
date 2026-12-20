import asyncio
import hashlib
import math
import os
from datetime import datetime
from pathlib import Path
from urllib.parse import quote_plus
from uuid import uuid4

from base.common.bootstrap import db, is_demo, text
from bson import ObjectId
from pymongo import UpdateOne

lua = (Path(__file__).resolve().parents[3] / "resources/chat/presence.lua").read_text()


def key(req, cid):
    return "activities:chat:presence:" + ("demo:" if is_demo(req) else "real:") + cid


async def presence(ws, cid, uid, connection, op):
    await ws.app.state.redis.eval(lua, 1, key(ws, cid), op, uid, connection)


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
    ids = [u.decode() for u in await req.app.state.redis.eval(lua, 1, key(req, cid), "offline", *members)]
    if not ids:
        return
    database = db(req)
    doc = (
        await database.deploymentConfigurations.find_one(
            {"_id": "deployment-configuration"}, {"branding": 1, "firebase.active": 1}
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
    snapshot = {uid: {} for uid in ids}
    if firebase or huawei:
        async for u in database.users.find(
            {"userId": {"$in": ids}}, {"userId": 1, "devices": 1, "locationCoordinates": 1}
        ):
            snapshot[u["userId"]] = {
                k: digest(token) for k, token in devices(u) if (huawei if token.startswith("hms:") else firebase)
            }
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
    hashed = digest("\n".join(k + "=" + v for k, v in sorted(data.items())))
    common = {
        "payload": data,
        "entityType": "chat",
        "entityId": cid,
        "title": title,
        "createdDate": ts,
        "updatedDate": ts,
        "createdUser": sender,
        "updatedUser": sender,
    }
    outbox_id = ObjectId()
    sync = str(uuid4())
    await database.notificationOutbox.insert_one(
        {
            **common,
            "_id": outbox_id,
            "syncKey": sync,
            "notificationType": "chat-message",
            "recipientScope": "chat-members",
            "recipientUserIds": ids,
            "deliveryStrategy": "multicast" if len(ids) >= 3 else "direct",
            "firebaseDevices": snapshot,
            "firebaseDeliveryRequested": bool(firebase or huawei),
            "body": body,
            "clickUrl": url,
            "iconUrl": icon,
            "badgeUrl": logo,
            "tag": "chat-" + cid,
            "payloadHash": hashed,
            "collapseKey": "chat-message:chat:" + cid + ":chat-members:" + hashed,
            "status": "pending",
            "pendingCounterTracked": True,
            "retryCount": 0,
            "nextRetryAt": ts,
            "tokenSuccessCount": 0,
            "tokenFailureCount": 0,
        }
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
                        "kind": "chat-message",
                        "category": "chat",
                        "message": body,
                        "sourceType": "chat",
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
        ordered=False,
    )
    await database.users.update_many({"userId": {"$in": ids}}, {"$inc": {"activities.notifications": 1}})
