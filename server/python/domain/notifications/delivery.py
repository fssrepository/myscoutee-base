import json
import os
import re
import time
import unicodedata
from datetime import UTC, datetime, timedelta
from pathlib import Path

import httpx
from base.common.bootstrap import prod, text
from base.domain.accounts.devices import remove_rejected_device
from base.domain.platform.credentials import unseal
from base.domain.platform.firebase import Firebase
from pymongo import ReturnDocument

from .chat import devices, digest, delivery_users, huawei_credentials, offline_members
from .jobs import stamp


def option(key, fallback, low=-2147483648, high=2147483647, prefix="NOTIFICATIONS_OUTBOX_"):
    raw = os.getenv(prefix + key, "")
    if not re.fullmatch(r"[+-]?[0-9]{1,10}", raw):
        return fallback
    n = int(raw)
    return n if low <= n <= high else fallback


def parameter(key, fallback, low, high):
    return option(key, min(high, max(low, fallback)), low, high, "MYSCOUTEE_NOTIFICATIONS_")


async def messaging(db):
    cfg = (await db.deploymentConfigurations.find_one({"_id": "deployment-configuration"}, {"firebase": 1}) or {}).get(
        "firebase"
    ) or {}
    if cfg.get("active"):
        return Firebase(cfg["projectId"], unseal("firebase-messaging-credential", cfg["messagingCredentialEnvelope"]))
    if os.getenv("FIREBASE_ENABLED", "true" if prod else "false").lower() != "true":
        raise RuntimeError("messaging is disabled")
    raw = Path(
        os.getenv(
            "FIREBASE_SERVICE_ACCOUNT_PATH",
            "/run/secrets/firebase-service-account.json" if prod else "../../secrets/firebase-service-account.json",
        )
    ).read_text()
    return Firebase(json.loads(raw)["project_id"], raw)


_grant = None


def huawei_response(response):
    if response.status_code != 200 or len(response.content) > 1048576:
        raise ValueError("Invalid Huawei response")
    return response.json()


async def huawei(client, token, item):
    global _grant
    credentials = huawei_credentials()
    if not credentials:
        raise ValueError("Huawei unavailable")
    app, secret = credentials
    now = time.monotonic()
    if not _grant or _grant[0] != credentials or now >= _grant[1]:
        auth = huawei_response(await client.post(
            "https://oauth-login.cloud.huawei.com/oauth2/v3/token",
            data={"grant_type": "client_credentials", "client_id": app, "client_secret": secret},
        ))
        access = auth.get("access_token")
        lifetime = str(auth.get("expires_in"))
        if (not isinstance(access, str) or not access.strip() or any(unicodedata.category(c) == "Cc" for c in access)
                or not lifetime.isascii() or not lifetime.isdigit() or not 1 <= int(lifetime) <= 2147483647):
            raise ValueError("Invalid Huawei grant")
        _grant = credentials, now + max(0, int(lifetime) - 60), access
    grant = _grant
    payload = {
        "validate_only": False,
        "message": {
            "token": [token],
            "android": {
                "notification": {
                    "title": item["title"],
                    "body": item["body"],
                    "click_action": {"type": 3},
                    "foreground_show": False,
                }
            },
        },
    }
    sent = await client.post(
        "https://push-api.cloud.huawei.com/v1/" + app + "/messages:send",
        headers={"Authorization": "Bearer " + grant[2]},
        json=payload,
    )
    if sent.status_code == 401 and grant is _grant:
        _grant = None
    result = huawei_response(sent)
    code = result.get("code")
    if code == "80000000":
        return True
    if code == "80300007":
        return False
    if code == "80200001" and grant is _grant:
        _grant = None
    if code == "80100000":
        report = json.loads(result["msg"])
        invalid = report.get("illegal_tokens")
        if (type(report.get("failure")) is int and report["failure"] == 1
                and type(report.get("success")) is int and report["success"] == 0
                and isinstance(invalid, list) and invalid and all(value == token for value in invalid)):
            return False
    raise ValueError("Huawei rejected delivery")


def push_payload(item):
    data = {k: v for k, v in (item.get("payload") or {}).items() if isinstance(v, str)}
    kind = text(item, "notificationType")
    logo = text(data, "productLogoUrl") or text(data, "product_logo_url")

    def image(key):
        value = text(item, key + "Url") or text(data, key)
        if value.removeprefix("/").lower() in ("", "assets/logo/heart.png", "assets/logo/heart.webp"):
            return logo
        return value

    title = text(item, "title") or text(data, "title") or text(data, "productName") or text(data, "product_name")
    body = text(item, "body") or text(data, "body") or "You have a new notification."
    url = text(item, "clickUrl") or text(data, "url") or "/game"
    tag = text(item, "tag") or text(data, "tag") or kind
    icon, badge = image("icon"), image("badge")
    data.pop("icon", None)
    data.pop("badge", None)
    fields = dict(type=kind, title=title, body=text(item, "body"), url=url, tag=tag, icon=icon, badge=badge)
    data.update({k: v for k, v in fields.items() if v})
    urgent = any(key in kind for key in ("chat", "invite", "asset-review"))
    return {"data": data, "webpush": {
        "data": data,
        "headers": {"Urgency": "high" if urgent else "normal"},
        "fcm_options": {"link": url},
        "notification": dict(title=title, body=body, icon=icon, badge=badge, tag=tag, timestamp=time.time_ns() // 1_000_000),
    }}


def apple_alert(message, token):
    alert = message["webpush"]["notification"]
    return {"token": token, "data": message["data"], "apns": {
        "headers": {"apns-push-type": "alert", "apns-priority": "10"},
        "payload": {"aps": {"alert": {"title": alert["title"], "body": alert["body"]}, "sound": "default"}},
    }}


async def dispatch(db, item, claim, redis=None):
    message = push_payload(item)
    data = message["data"]
    topic = text(item, "topicName") if item.get("deliveryStrategy") == "topic" else ""
    if topic:
        async with httpx.AsyncClient(timeout=10, trust_env=False) as client:
            await (await messaging(db)).send(client, {"topic": topic.removeprefix("/topics/"), **message})
        return 1, 0
    snapshot = item.get("firebaseDevices")
    if snapshot is None and item.get("firebaseDeliveryRequested") is not None:
        snapshot = {}
    if snapshot is not None:
        ids = [uid for uid, registrations in snapshot.items() if registrations]
    else:
        ids = list(dict.fromkeys(uid.strip() for uid in item.get("recipientUserIds") or [] if isinstance(uid, str) and uid.strip()))
        if ids and item.get("notificationType") == "chat-message":
            room = text(item, "entityId") or text(data, "chatId")
            if room and redis is not None:
                ids = await offline_members(redis, False, room, ids)
    done = set(item.get("completedPushHashes") or [])
    success = item.get("tokenSuccessCount") or 0
    failure = item.get("tokenFailureCount") or 0
    if not ids:
        return success, failure
    if (success or failure) and not done:
        raise RuntimeError("missing delivery checkpoint")
    failed = {}
    fcm = None
    async with httpx.AsyncClient(timeout=10, trust_env=False) as client:
        sender = data.get("senderUserId") or data.get("actorUserId") or item.get("createdUser")
        for u in await delivery_users(db, ids, sender):
            for device, addr in devices(u):
                key = digest(addr)
                if (
                    key in done
                    or (snapshot is None and addr.startswith(("ios:", "hms:")))
                    or (snapshot is not None and snapshot.get(u["userId"], {}).get(device) != key)
                ):
                    continue
                token = addr[4:] if addr.startswith(("ios:", "hms:")) else addr
                accepted, invalid = True, False
                provider = addr[:4] if addr.startswith(("ios:", "hms:")) else "firebase"
                if provider in failed:
                    continue
                try:
                    if provider == "hms:":
                        accepted = await huawei(client, token, message["webpush"]["notification"])
                        invalid = not accepted
                    else:
                        if fcm is None:
                            fcm = await messaging(db)
                        payload = apple_alert(message, token) if provider == "ios:" else {"token": token, **message}
                        try:
                            await fcm.send(client, payload)
                        except httpx.HTTPStatusError as failure_response:
                            details = failure_response.response.json().get("error", {}).get("details", [])
                            code = next(filter(None, (text(detail, "errorCode") for detail in details)), "")
                            if not code:
                                raise
                            accepted = False
                            invalid = code in ("UNREGISTERED", "INVALID_ARGUMENT")
                except Exception as error:
                    failed[provider] = error
                    continue
                success += int(accepted)
                failure += int(not accepted)
                done.add(key)
                res = await db.notificationOutbox.update_one(
                    claim,
                    {
                        "$addToSet": {"completedPushHashes": key},
                        "$set": {"tokenSuccessCount": success, "tokenFailureCount": failure},
                    },
                )
                if not res.matched_count:
                    raise RuntimeError("delivery lease changed")
                if invalid:
                    await remove_rejected_device(db.users, u["userId"], device, addr)
    if failed:
        raise next(iter(failed.values()))
    return success, failure


async def deliver(db, demo, at, redis=None):
    rows = db.notificationOutbox
    ts = stamp(at)
    await rows.update_many(
        {"baseGroupId": None, "status": "running", "lockedUntil": {"$lte": ts}},
        {"$set": {"status": "pending"}, "$unset": {"lockedUntil": ""}},
    )
    due = {
        "baseGroupId": None,
        "status": "pending",
        "$and": [{"$or": [{k: None}, {k: {"$lte": ts}}]} for k in ("nextRetryAt", "lockedUntil")],
    }
    hour = at.astimezone().hour
    start = parameter("FIREBASE_WINDOW_START_HOUR", option("DELIVERY_WINDOW_START_HOUR", 0, 0, 24), 0, 23)
    end = parameter("FIREBASE_WINDOW_END_HOUR", option("DELIVERY_WINDOW_END_HOUR", 24, 0, 24), 0, 24)
    if not (start <= hour < end if start < end else hour >= start or hour < end):
        due["firebaseDeliveryRequested"] = False
    count = 0
    async for row in (
        rows.find(due, {"_id": 1}).sort("createdDate", 1).limit(max(1, min(500, option("BATCH_SIZE", 50))))
    ):
        if row.get("_id") in (None, ""):
            continue
        lock = {
            "status": "running",
            "startedDate": ts,
            "updatedDate": ts,
            "lockedUntil": stamp(datetime.now(UTC) + timedelta(milliseconds=max(1000, option("LEASE_MS", 300000)))),
        }
        item = await rows.find_one_and_update(
            {**due, "_id": row["_id"]}, {"$set": lock}, return_document=ReturnDocument.AFTER
        )
        if not item:
            continue
        claim = {"_id": row["_id"], "status": "running", "lockedUntil": lock["lockedUntil"]}
        fields = {"pendingCounterTracked": False}
        unset = {"lockedUntil": ""}
        try:
            ok, bad = (
                await dispatch(db, item, claim, redis)
                if not demo and item.get("firebaseDeliveryRequested") is not False
                else (0, 0)
            )
            fields.update(status="sent", sentDate=stamp(datetime.now(UTC)), tokenSuccessCount=ok, tokenFailureCount=bad)
            unset.update(lastError="", completedPushHashes="")
        except Exception:
            n = (item.get("retryCount") or 0) + 1
            fields.update(status="failed", retryCount=n, nextRetryAt=None, lastError="Push delivery failed.")
            if n < parameter("MAX_RETRIES", max(1, option("MAX_RETRIES", 5)), 0, 20):
                seconds = parameter("INITIAL_BACKOFF_SECONDS", option("RETRY_BASE_MS", 60000) // 1000, 1, 86400)
                deadline = datetime.now(UTC) + timedelta(seconds=seconds << min(n - 1, 8))
                fields.update(
                    status="pending",
                    nextRetryAt=stamp(deadline),
                    pendingCounterTracked=bool(item.get("pendingCounterTracked")),
                )
        fields["updatedDate"] = stamp(datetime.now(UTC))
        await rows.update_one(claim, {"$set": fields, "$unset": unset})
        count += 1
    return count
