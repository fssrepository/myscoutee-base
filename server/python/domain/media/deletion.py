import asyncio
from datetime import timedelta
from uuid import uuid4

from .assets import bucket, storage, validate

permanent = set(
    "AccessDenied InvalidAccessKeyId SignatureDoesNotMatch InvalidArgument InvalidRequest InvalidBucketName NoSuchBucket MethodNotAllowed HTTP_400 HTTP_401 HTTP_403 HTTP_404 HTTP_405".split()
)


def remove(keys):
    for key in keys:
        validate(key)
    result = storage().delete_objects(Bucket=bucket, Delete={"Objects": [{"Key": k} for k in keys], "Quiet": True})
    return {f["Key"]: f.get("Code") or "Unknown" for f in result.get("Errors", [])}


async def delete_batch(db, demo, now):
    rows = db.mediaDeletions
    await rows.update_many(
        {"baseGroupId": None, "status": "processing", "attempts": {"$gte": 3}, "nextAttemptAt": {"$lte": now}},
        {"$set": {"status": "failed", "lastError": "OutcomeUnknown"}, "$unset": {"nextAttemptAt": "", "claim": ""}},
    )
    due = {
        "baseGroupId": None,
        "status": {"$in": ["pending", "retry", "processing"]},
        "attempts": {"$lt": 3},
        "nextAttemptAt": {"$lte": now},
    }
    ids = [r["_id"] async for r in rows.find(due, {"_id": 1}).sort([("nextAttemptAt", 1), ("_id", 1)]).limit(100)]
    if not ids:
        return 0
    claim = str(uuid4())
    due["_id"] = {"$in": ids}
    await rows.update_many(
        due,
        {
            "$set": {"claim": claim, "status": "processing", "nextAttemptAt": now + timedelta(seconds=120)},
            "$inc": {"attempts": 1},
        },
    )
    items = await rows.find({"_id": due["_id"], "claim": claim}).to_list()
    if not items:
        return 0
    keys = {r["key"] for r in items}
    try:
        failures = await asyncio.to_thread(remove, keys)
    except Exception:
        failures = dict.fromkeys(keys, "OutcomeUnknown")
    ok = []
    for row in items:
        code = failures.get(row["key"])
        if not code:
            ok.append(row["_id"])
            continue
        final = row["attempts"] >= 3 or code in permanent
        change = {"$set": {"status": "failed" if final else "retry", "lastError": code}, "$unset": {"claim": ""}}
        if final:
            change["$unset"]["nextAttemptAt"] = ""
        else:
            change["$set"]["nextAttemptAt"] = now + timedelta(minutes=1)
        await rows.update_one({"_id": row["_id"], "claim": claim}, change)
    if ok:
        await rows.delete_many({"_id": {"$in": ok}, "claim": claim})
    return len(ok)
