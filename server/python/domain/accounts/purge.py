import hashlib
import json
import os
from datetime import UTC, datetime, timedelta
from pathlib import Path
from urllib.parse import parse_qs, urlsplit

from base.domain.chat.polls import remove_votes
from base.domain.chat.preview import message_preview, order
from base.domain.media.assets import segment, validate
from base.domain.notifications.jobs import stamp
from pymongo import ReturnDocument, UpdateOne

from .lifecycle import adjust_pending

policy = json.loads((Path(__file__).resolve().parents[3] / "resources/accounts/erasure.json").read_text())


def retention():
    try:
        return max(1, min(365, int(os.getenv("USERS_ACCOUNT_PURGE_WINDOW_DAYS", "30"))))
    except ValueError:
        return 30


async def enqueue(db, uid, refs, at):
    # Identity and media can be separate services. Persist receipts before removing references.
    keys = set()
    owner = segment(uid)
    if not owner:
        return
    for ref in refs:
        if not isinstance(ref, str):
            continue
        url = urlsplit(ref)
        if not url.path.endswith(("/media/private", "/media/public")):
            continue
        key = parse_qs(url.query).get("key", [""])[0]
        parts = key.removeprefix("public/demo/").removeprefix("private/").split("/")
        if len(parts) < 3 or parts[1] != owner or parts[0] not in ("images", "audio", "voice", "documents"):
            continue
        validate(key)
        if parts[0] == "images" and parts[-1] in policy["variants"]:
            keys.update(key.rsplit("/", 1)[0] + "/" + v for v in policy["variants"])
        else:
            keys.add(key)
    if keys:
        await db.mediaDeletions.bulk_write(
            [
                UpdateOne(
                    {"_id": hashlib.md5(("null\n" + key).encode(), usedforsecurity=False).hexdigest()},
                    {
                        "$setOnInsert": {
                            "key": key,
                            "baseGroupId": None,
                            "status": "pending",
                            "attempts": 0,
                            "createdAt": at,
                            "nextAttemptAt": at,
                        }
                    },
                    upsert=True,
                )
                for key in keys
            ],
            ordered=False,
        )


def matches(fields, uid):
    return {"$or": [{field: uid} for field in fields]}


async def redact_replies(rows, msg):
    if msg.get("id"):
        await rows.update_many(
            {"chatId": msg["chatId"], "replyTo.id": msg["id"]},
            {"$set": policy["deletedQuote"], "$unset": {"replyTo.senderId": "", "replyTo.subjectUserId": ""}},
        )


HIDDEN_PREVIEW = {
    "$set": {"lastMessage": "Message unavailable", "lastSenderId": ""},
    "$unset": {"lastSubjectUserId": ""},
}


async def chats(db, uid, at):
    uid = uid.strip()
    if not uid:
        return
    rows = db.chatMessages
    owned = await db.chats.distinct("id", matches(["ownerUserId", "memberIds", "lastSenderId", "lastSubjectUserId"], uid))
    activity = await rows.distinct("chatId", matches(
        ["messageSenderUserIds", "messageReadByUserIds", "messageReactionUserIds", "pollVoterUserIds"], uid,
    ))
    ids = dict.fromkeys(v.strip() for v in owned + activity if isinstance(v, str) and v.strip())
    async for msg in rows.find({"senderAvatar.id": uid}, {"attachments": 1, "id": 1, "chatId": 1, "deletedAtIso": 1}):
        await enqueue(db, uid, [a.get(k) for a in msg.get("attachments") or [] for k in ("url", "previewUrl")], at)
        deleted = policy["deletedMessage"].copy()
        if not msg.get("deletedAtIso"):
            deleted.update(deletedAtIso=stamp(at), deletedByUserId=uid)
        await rows.update_one({"_id": msg["_id"], "senderAvatar.id": uid}, {"$set": deleted})
        await redact_replies(rows, msg)
    async for msg in rows.find({"pollVoterUserIds": uid}, {"attachments": 1}):
        items = msg.get("attachments") or []
        original = items.copy()
        items = [remove_votes(item, lambda voter: voter == uid) for item in items]
        if not (
            await rows.update_one(
                {"_id": msg["_id"], "attachments": original},
                {"$set": {"attachments": items}, "$pull": {"pollVoterUserIds": uid}},
            )
        ).matched_count:
            raise RuntimeError("poll changed")
    await rows.update_many(
        matches(["messageReadByUserIds", "messageReactionUserIds", "readBy.id", "reactions.userId"], uid),
        {
            "$pull": {
                "messageReadByUserIds": uid,
                "messageReactionUserIds": uid,
                "readBy": {"id": uid},
                "reactions": {"userId": uid},
            }
        },
    )
    await rows.update_many({"pinnedByUserId": uid}, {"$set": {"pinnedByUserId": "", "pinnedAtIso": ""}})
    await rows.update_many(
        {"deletedByUserId": uid}, {"$set": {"deletedByName": policy["deletedMessage"]["deletedByName"]}}
    )
    await db.chats.update_many({"memberIds": uid}, {"$pull": {"memberIds": uid}})
    for cid in ids:
        latest = await rows.find_one({"chatId": cid}, sort=order)
        fields = message_preview(latest or {})
        del fields["dateIso"]
        await db.chats.update_many({"id": cid, "archivedAtIso": None}, {"$set": fields})
        await db.chats.update_many(
            {"id": cid, "archivedAtIso": {"$ne": None}, **matches(["lastSenderId", "lastSubjectUserId"], uid)},
            HIDDEN_PREVIEW,
        )


async def clean(db, user, at):
    uid = user["userId"]
    await enqueue(db, uid, user.get("images") or [], at)
    await chats(db, uid, at)
    for name, fields in policy["remove"].items():
        await db[name].delete_many(matches(fields, uid))
    for name, fields in policy["anonymize"].items():
        for field in fields:
            await db[name].update_many({field: uid}, {"$set": {field: "deleted-user"}})
    await db.userNotifications.update_many(
        matches(policy["senderFields"], uid), {"$set": policy["redactedNotification"]}
    )


async def purge(db, demo, at):
    ts = stamp(at)
    jobs = db.accountPurgeJobs
    done = 0
    due = {
        "baseGroupId": None,
        "$or": [
            {"status": "pending"},
            {"status": "failed", "nextRetryAtIso": {"$lte": ts}},
            {"status": "running", "lockedUntilIso": {"$lte": ts}},
        ],
    }
    scope = {
        "profileStatus": {"$in": ["deleted", "onboarding"]},
        "deletedAtIso": {"$gt": "", "$lte": stamp(at - timedelta(days=retention()))},
    }
    projection = {
        "userId": 1,
        "profileStatus": 1,
        "deletedAtIso": 1,
        "images": 1,
        "accountPurgePendingCounterTracked": 1,
    }
    async for user in db.users.find(scope, projection):
        uid = user.get("userId")
        if not uid:
            continue
        await jobs.update_one(
            {"userId": uid},
            {
                "$setOnInsert": {
                    "baseGroupId": None,
                    "userHash": hashlib.sha256(("account-purge:" + uid).encode()).hexdigest(),
                    "status": "pending",
                    "stage": "queued",
                    "retryCount": 0,
                    "createdDate": ts,
                    "updatedDate": ts,
                }
            },
            upsert=True,
        )
    async for pending in jobs.find(due):
        uid = pending.get("userId")
        if not uid or pending.get("ownedEventIds") or pending.get("ownedAssetIds"):
            continue
        locked = stamp(datetime.now(UTC) + timedelta(minutes=30))
        owner = {"_id": pending["_id"], "userId": uid, "status": "running", "lockedUntilIso": locked}
        job = await jobs.find_one_and_update(
            {**due, "_id": pending["_id"], "userId": uid},
            {
                "$set": {
                    "status": "running",
                    "lockedUntilIso": locked,
                    "startedAtIso": pending.get("startedAtIso") or ts,
                    "stage": "start",
                    "updatedDate": ts,
                },
                "$unset": {"nextRetryAtIso": "", "lastError": ""},
            },
            return_document=ReturnDocument.AFTER,
        )
        if not job:
            continue
        try:
            user = await db.users.find_one({"userId": uid}, projection)
            if user:
                match = {k: user.get(k) for k in ("_id", "userId", "profileStatus", "deletedAtIso")}
                if not await db.users.find_one({"$and": [scope, match]}, {"_id": 1}):
                    await jobs.update_one(
                        owner, {"$set": {"status": "pending", "stage": "queued"}, "$unset": {"lockedUntilIso": ""}}
                    )
                    continue
                await clean(db, user, at)
                if not (await db.users.delete_one(match)).deleted_count:
                    raise RuntimeError("account changed")
                if user.get("accountPurgePendingCounterTracked"):
                    await adjust_pending(db, -1, ts)
                done += 1
            finished = stamp(datetime.now(UTC))
            await jobs.update_one(
                owner,
                {
                    "$set": {
                        "status": "completed",
                        "stage": "completed",
                        "ownedEventIds": [],
                        "ownedAssetIds": [],
                        "completedAtIso": finished,
                        "updatedDate": finished,
                    },
                    "$unset": {"userId": "", "lockedUntilIso": "", "nextRetryAtIso": "", "lastError": ""},
                },
            )
        except Exception as error:
            retry = (job.get("retryCount") or 0) + 1
            deadline = datetime.now(UTC) + timedelta(minutes=min(1440, 15 << min(retry - 1, 7)))
            await jobs.update_one(
                owner,
                {
                    "$set": {
                        "status": "failed",
                        "retryCount": retry,
                        "nextRetryAtIso": stamp(deadline),
                        "lastError": type(error).__name__,
                        "updatedDate": stamp(datetime.now(UTC)),
                    },
                    "$unset": {"lockedUntilIso": ""},
                },
            )
    return done
