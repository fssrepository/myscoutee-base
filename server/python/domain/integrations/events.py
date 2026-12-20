import asyncio
import hmac
import json
from datetime import timedelta
from pathlib import Path
from uuid import uuid4

from base.common.bootstrap import text
from base.domain.platform.credentials import seal, unseal
from pymongo.errors import DuplicateKeyError
from starlette.exceptions import HTTPException

from . import callback, oauth, settings

directory = Path(__file__).resolve().parents[3] / "resources/integrations"
catalog = json.loads((directory / "operator.attention.json").read_text())
errors = json.loads((directory / "event-errors.json").read_text())
queue = {"protocol": "mcp-events", "status": {"$in": ["PENDING", "RETRY", "SENDING"]}}


def error(key, value):
    code, message = errors[key]
    return {"error": {"code": code, "message": message, "data": {"limit" if code == -32013 else "reason": value}}}


async def full(db, uid, extra=0):
    for limit, where in [(10000, {}), (1000, {"ownerUserId": uid})]:
        if await db.integrationWebhookDeliveries.count_documents({**queue, **where}, limit=limit) + extra >= limit:
            return True
    return False


async def allowed(db, sub):
    _, origin = await settings.endpoint(db)
    grant = await db.mcpAuthorizations.find_one(
        {
            "_id": sub["grantId"],
            "ownerUserId": sub["ownerUserId"],
            "tokenId": sub["tokenId"],
            "clientId": sub["clientId"],
            "kind": "grant",
            "resource": origin + "/mcp/private",
            "revoked": {"$ne": True},
            "expiresAt": {"$gt": settings.utc()},
        }
    )
    if not await oauth.connection(db, grant):
        return False
    user = await db.users.find_one({"userId": sub["ownerUserId"]})
    return (
        settings.active(user)
        and user.get("operator") is True
        and not user.get("workspaceGroupId")
        and settings.mode(user, sub["tokenId"], True) == "full"
    )


async def handle(req, db, user, mode, grant):
    if not grant:
        raise HTTPException(403)
    can = mode == "full" and user.get("operator") is True
    if req.method == "GET":
        return {"result": {"events": [catalog] if can else []}}
    add = req.url.path.endswith("/subscribe")
    if add and mode != "full":
        return error("denied", "access_denied")
    try:
        if len(await req.body()) > 65536:
            raise ValueError()
        data = await req.json()
        if not isinstance(data, dict):
            raise ValueError()
    except ValueError:
        raise HTTPException(400)
    args = data.get("arguments")
    d = data.get("delivery")
    if (
        data.get("name") != catalog["name"]
        or not isinstance(d, dict)
        or d.get("mode") != "webhook"
        or not isinstance(args, dict)
        or len(args) != 1
        or not text(args, "resourceId")
        or text(args, "resourceId") != args["resourceId"]
        or len(args["resourceId"]) > 200
    ):
        return error("invalid", "invalid_arguments")
    url = d.get("url") or ""
    try:
        callback.address(url)
    except (ValueError, TypeError, AttributeError):
        return error("invalid", "invalid_callback_url")
    secret = d.get("secret")
    if add:
        try:
            callback.secret_key(secret)
        except ValueError:
            return error("invalid", "invalid_signing_secret")
    if data.get("cursor") is not None:
        return error("invalid", "replay_not_supported")
    uid = user["userId"]
    identity = [uid, grant["tokenId"], grant["clientId"], url, data["name"], args["resourceId"]]
    sid = "sub_" + settings.digest("".join(str(len(s.encode("utf-16-le")) // 2) + ":" + s for s in identity))
    rows = db.mcpEventSubscriptions
    old = await rows.find_one({"_id": sid})
    where = {"_id": sid, "version": (old or {}).get("version")}
    now = settings.utc()
    if not add:
        if old:
            fields = {"enabled": False, "generation": str(uuid4()), "deleteAfter": now + timedelta(days=7)}
            if not (
                await rows.update_one(
                    where,
                    {
                        "$set": fields,
                        "$inc": {"version": 1},
                        "$unset": {"secret": "", "previousSecret": "", "verifiedUntil": ""},
                    },
                )
            ).matched_count:
                return error("conflict", "conflict")
        return {"result": {}}
    if not can or args["resourceId"] != "node":
        return error("denied", "access_denied")
    if await full(db, uid):
        return error("queue", "pending_deliveries")
    ttl = data.get("ttlMs", 86400000)
    if type(ttl) is not int or ttl < 1:
        return error("invalid", "invalid_ttl")
    active = old and old.get("enabled") and old["expiresAt"] > now
    limit = {"ownerUserId": uid, "enabled": True, "expiresAt": {"$gt": now}}
    if not active and await rows.count_documents(limit, limit=100) >= 100:
        return error("limit", "subscriptions")
    row = {
        "_id": sid,
        "ownerUserId": uid,
        "tokenId": grant["tokenId"],
        "clientId": grant["clientId"],
        "grantId": grant["_id"],
        "callbackUrl": url,
        "name": catalog["name"],
        "resourceId": "node",
        "enabled": True,
        "truncated": False,
        "secretHash": settings.digest(secret),
        "secret": seal("mcp-events/" + sid, secret),
        "version": (old or {}).get("version", -1) + 1,
    }
    cached = await rows.find_one(
        {
            **{k: row[k] for k in ("ownerUserId", "tokenId", "clientId", "callbackUrl", "secretHash")},
            "verifiedUntil": {"$gt": now},
            "enabled": True,
        }
    )
    if cached:
        row["verifiedUntil"] = cached["verifiedUntil"]
    else:
        gate = "mcp:verify:" + str(int(now.timestamp()))
        if await req.app.state.redis.incr(gate) > 4:
            return error("throttle", "callback_rate")
        await req.app.state.redis.expire(gate, 2)
        challenge = str(uuid4()) + str(uuid4())
        try:
            code, raw = await asyncio.to_thread(
                callback.send,
                url,
                sid,
                "msg_verification_" + str(uuid4()),
                [secret],
                json.dumps({"type": "verification", "challenge": challenge}),
            )
            if (
                not 200 <= code < 300
                or len(raw) > 65536
                or not hmac.compare_digest(json.loads(raw)["challenge"], challenge)
            ):
                raise ValueError()
        except TimeoutError:
            return error("timeout", "timeout")
        except Exception:
            return error("callback", "challenge_failed")
        row["verifiedUntil"] = settings.utc() + timedelta(minutes=5)
    if not await allowed(db, row):
        return error("denied", "access_denied")
    now = settings.utc()
    if not active and await rows.count_documents(limit, limit=100) >= 100:
        return error("limit", "subscriptions")
    row["generation"] = old["generation"] if active and old.get("grantId") == grant["_id"] else str(uuid4())
    if old and old.get("secret") and old.get("secretHash") != row["secretHash"]:
        row.update(previousSecret=old["secret"], previousSecretUntil=now + timedelta(seconds=120))
    elif old and old.get("previousSecretUntil") and old["previousSecretUntil"] > now and old.get("previousSecret"):
        row.update(previousSecret=old["previousSecret"], previousSecretUntil=old["previousSecretUntil"])
    expires = now + timedelta(milliseconds=min(ttl, 86400000))
    row.update(expiresAt=expires, deleteAfter=expires + timedelta(days=7))
    try:
        if old:
            if not (await rows.replace_one(where, row)).matched_count:
                return error("conflict", "conflict")
        else:
            await rows.insert_one(row)
    except DuplicateKeyError:
        return error("conflict", "conflict")
    return {
        "result": {
            "id": sid,
            "refreshBefore": settings.iso(expires),
            "cursor": None,
            "truncated": bool(old and old.get("truncated")),
        }
    }


async def enqueue(db, user, key):
    uid = user["userId"]
    now = settings.utc()
    where = {
        "ownerUserId": uid,
        "name": catalog["name"],
        "resourceId": "node",
        "enabled": True,
        "expiresAt": {"$gt": now},
    }
    subs = await db.mcpEventSubscriptions.find(where, {"generation": 1, "tokenId": 1}).to_list()
    if not subs:
        return
    if await full(db, uid, len(subs)):
        await db.mcpEventSubscriptions.update_many(
            {"_id": {"$in": [s["_id"] for s in subs]}}, {"$set": {"truncated": True}, "$inc": {"version": 1}}
        )
        return
    ts = settings.iso(now)
    for sub in subs:
        if settings.mode(user, sub["tokenId"], True) != "full":
            continue
        eid = "evt_" + settings.digest(sub["_id"] + ":" + sub["generation"] + ":" + key)
        payload = dict(
            eventId=eid,
            name=catalog["name"],
            timestamp=ts,
            data={"resourceId": "node", "kind": "release-available"},
            cursor=None,
        )
        item = dict(
            subscriptionId=sub["_id"],
            ownerUserId=uid,
            eventType=catalog["name"],
            resourceType="operator",
            resourceExternalId="node",
            protocol="mcp-events",
            subscriptionGeneration=sub["generation"],
            payloadJson=json.dumps(payload, separators=(",", ":")),
            status="PENDING",
            attemptCount=0,
            createdAtIso=ts,
            nextAttemptAtIso=ts,
            deleteAfter=now + timedelta(days=7),
        )
        await db.integrationWebhookDeliveries.update_one({"_id": eid}, {"$setOnInsert": item}, upsert=True)


async def deliver(db, demo, at):
    rows = db.integrationWebhookDeliveries
    due = {**queue, "nextAttemptAtIso": {"$lte": settings.iso(at)}}
    count = 0
    async for item in rows.find(due).sort("nextAttemptAtIso", 1).limit(4):
        now = settings.utc()
        key = item["_id"]
        lease = settings.iso(now + timedelta(minutes=1))
        if not (
            await rows.update_one(
                {**due, "_id": key, "status": item["status"]},
                {"$set": {"status": "SENDING", "nextAttemptAtIso": lease}},
            )
        ).matched_count:
            continue
        code = 410
        try:
            sub = await db.mcpEventSubscriptions.find_one(
                {
                    "_id": item["subscriptionId"],
                    "ownerUserId": item["ownerUserId"],
                    "generation": item["subscriptionGeneration"],
                    "resourceId": "node",
                    "name": catalog["name"],
                    "enabled": True,
                    "expiresAt": {"$gt": now},
                }
            )
            if (
                sub
                and item.get("eventType") == sub["name"]
                and item.get("resourceExternalId") == "node"
                and await allowed(db, sub)
            ):
                purpose = "mcp-events/" + sub["_id"]
                keys = [unseal(purpose, sub["secret"])]
                if sub.get("previousSecret") and sub.get("previousSecretUntil") > now:
                    keys.append(unseal(purpose, sub["previousSecret"]))
                code, _ = await asyncio.to_thread(
                    callback.send, sub["callbackUrl"], sub["_id"], key, keys, item["payloadJson"]
                )
        except Exception:
            code = 0
        n = item.get("attemptCount", 0)
        changed = {"status": "SENT", "sentAtIso": settings.iso(settings.utc()), "lastError": ""}
        if not 200 <= code < 300:
            final = 400 <= code < 500 and code != 429
            n += int(not final)
            changed = {
                "status": "FAILED" if final or n >= 3 else "RETRY",
                "attemptCount": n,
                "lastError": "http_" + str(code) if code else "IOException",
            }
            if changed["status"] == "RETRY":
                changed["nextAttemptAtIso"] = settings.iso(settings.utc() + timedelta(seconds=5 if n == 1 else 30))
        await rows.update_one({"_id": key, "status": "SENDING", "nextAttemptAtIso": lease}, {"$set": changed})
        count += 1
    return count
