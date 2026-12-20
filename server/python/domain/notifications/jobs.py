import asyncio
import fcntl
import logging
import time
from datetime import UTC, datetime, timedelta
from uuid import uuid4
from zoneinfo import ZoneInfo

from base.domain.integrations.settings import demo_realm

log = logging.getLogger(__name__)


def stamp(dt):
    return dt.isoformat(timespec="milliseconds").replace("+00:00", "Z")


async def tick(db, demo, handlers):
    jobs = db.notificationRuleConfigs
    where = {
        "enabled": True,
        "baseGroupId": None,
        "ruleKey": {"$in": list(handlers)},
        "triggerKind": {"$in": ["timed", "scheduled_process"]},
    }
    async for rule in jobs.find(where, {"ruleKey": 1, "timing": 1, "runState.lastRunAtIso": 1}):
        key = rule["ruleKey"]
        timing = rule.get("timing") or {}
        seconds = timing.get("intervalSeconds") or 60
        now = datetime.now(UTC)
        last = (rule.get("runState") or {}).get("lastRunAtIso")
        if (
            timing.get("mode") != "interval"
            or seconds < 1
            or last
            and datetime.fromisoformat(last) + timedelta(seconds=seconds) > now
        ):
            continue
        if (
            timing.get("time")
            and now.astimezone(ZoneInfo(timing.get("timezone") or "UTC")).strftime("%H:%M") < timing["time"]
        ):
            continue
        if key == "integration-webhooks" and not await db.integrationWebhookDeliveries.find_one(
            {"status": {"$in": ["PENDING", "RETRY", "SENDING"]}}, {"_id": 1}
        ):
            continue
        if key == "notification-outbox" and not await db.notificationOutbox.find_one(
            {
                "baseGroupId": None,
                "$or": [{"status": "pending"}, {"status": "running", "lockedUntil": {"$lte": stamp(now)}}],
            },
            {"_id": 1},
        ):
            continue
        start = stamp(now)
        match = {
            "_id": rule["_id"],
            "enabled": True,
            "runState.lastRunAtIso": last or {"$in": [None, ""]},
            "$or": [
                {"runState.currentStatus": {"$ne": "running"}},
                {"runState.startedAtIso": None},
                {"runState.startedAtIso": {"$lte": stamp(now - timedelta(hours=2))}},
            ],
        }
        fields = {
            "runState.currentStatus": "running",
            "runState.startedAtIso": start,
            "runState.finishedAtIso": "",
            "runState.durationMillis": 0,
            "runState.progressPercent": 0,
            "runState.progressDetail": key,
            "updatedUser": key,
            "updatedDate": start,
        }
        if not (await jobs.update_one(match, {"$set": fields})).matched_count:
            continue
        try:
            count = await handlers[key](db, demo, now)
            status = "completed"
        except Exception as error:
            log.error("Job %s failed (%s)", key, type(error).__name__)
            count, status = 0, "failed"
        end = datetime.now(UTC)
        finish = stamp(end)
        elapsed = max(0, int((end - now).total_seconds() * 1000))
        detail = f"{key}.{status}"
        entry = {
            "id": str(uuid4()),
            "runnerUser": key,
            "trigger": "scheduled",
            "startedAtIso": start,
            "finishedAtIso": finish,
            "status": status,
            "processedCount": count,
            "durationMillis": elapsed,
            "detail": detail,
        }
        fields = {
            "runState.currentStatus": status,
            "runState.progressPercent": 100,
            "runState.progressDetail": detail,
            "runState.lastRunAtIso": finish,
            "runState.lastRunCount": count,
            "runState.lastRunStatus": status,
            "runState.lastRunDetail": detail,
            "runState.lastRunUser": key,
            "runState.durationMillis": elapsed,
            "runState.finishedAtIso": finish,
            "updatedUser": key,
            "updatedDate": finish,
        }
        if status == "completed":
            fields["runState.pendingClaimedCount"] = 0
        await jobs.update_one(
            {"_id": rule["_id"], "runState.startedAtIso": start, "runState.currentStatus": "running"},
            {"$set": fields, "$push": {"runHistory": {"$each": [entry], "$position": 0, "$slice": 12}}},
        )


async def schedule(app, handlers):
    # Only one Uvicorn process per container polls. MongoDB arbitrates between replicas.
    with open("/tmp/myscoutee-scheduler.lock", "a") as lease:
        while True:
            try:
                fcntl.flock(lease, fcntl.LOCK_EX | fcntl.LOCK_NB)
                break
            except BlockingIOError:
                await asyncio.sleep(10)
        next_check = time.monotonic() + 120
        realm = app.state.demo if demo_realm else app.state.real
        other = {k: v for k, v in handlers.items() if k != "integration-webhooks"}
        while True:
            if "integration-webhooks" in handlers and time.monotonic() >= next_check:
                try:
                    await app.state.release_check(app.state)
                except Exception as error:
                    log.warning("Release check failed (%s)", type(error).__name__)
                next_check = time.monotonic() + 21600
            for db in app.state.catalogs:
                try:
                    await tick(db, db is not app.state.real, handlers if db is realm else other)
                except Exception as error:
                    log.error("Scheduler unavailable (%s)", type(error).__name__)
            await asyncio.sleep(1 if "integration-webhooks" in handlers else 10)
