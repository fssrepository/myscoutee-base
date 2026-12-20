import base64
import hashlib
import html
import json
import os
import re
from datetime import UTC, datetime, timedelta
from pathlib import Path
from urllib.parse import urljoin, urlsplit

import httpx
from base.common.bootstrap import prod, text
from base.domain.notifications.jobs import stamp
from base.domain.platform.credentials import seal, unseal
from pymongo import ReturnDocument

from .purge import retention

directory = Path(__file__).resolve().parents[3] / "resources/email"
layout = [(directory / f"delivery.{suffix}").read_text() for suffix in ["txt", "html"]]


async def send(db, demo, cfg, brand, labels, uid, episode, email, name, purge_at):
    if not email:
        return "failed", None, 0
    hashed = hashlib.sha256(email.lower().encode()).hexdigest()
    if await db.emailUnsubscriptions.find_one({"_id": hashed}, {"_id": 1}):
        return "unsubscribed", None, 0
    base = os.getenv("EMAIL_BASE_URL", "https://localhost" if prod else "http://localhost").rstrip("/")
    logo = urljoin(base + "/", text(brand, "logoUrl"))
    if urlsplit(base).scheme not in ("https", "http") or urlsplit(logo).scheme not in ("https", "http"):
        return "failed", None, 0
    ticket = seal("email-unsubscribe-v1", json.dumps({"recipientHash": hashed, "mode": "DEMO" if demo else "REAL"}))
    token = base64.urlsafe_b64encode(json.dumps(ticket).encode()).decode().rstrip("=")
    address = cfg["fromEmail"]
    sender = text(cfg, "fromName") or brand["productName"]
    subject = labels["account.deletion.warning.subject"]
    body = labels["account.deletion.warning.body"].replace("{{purgeAt}}", stamp(purge_at)).replace("{{name}}", name)
    values = {
        "logo": logo,
        "product": brand["productName"],
        "subject": subject,
        "body": body,
        "sender": labels["email.sender"],
        "address": f"{sender} <{address}>",
        "link": base + "/api/public/email/unsubscribe#token=" + token,
        "action": labels["email.unsubscribe.action"],
    }
    content = [
        {
            "type": mime,
            "value": re.sub(r"{{(\w+)}}", lambda m: html.escape(values[m[1]]) if i else values[m[1]], layout[i]),
        }
        for i, mime in enumerate(("text/plain", "text/html"))
    ]
    payload = {
        "from": {"email": address, "name": sender},
        "reply_to": {"email": address},
        "subject": subject,
        "personalizations": [
            {"to": [{"email": email, "name": name}], "custom_args": {"deletionEpisode": uid + ":" + episode}}
        ],
        "content": content,
    }
    key = unseal("operator-email-provider", cfg["credential"])
    endpoint = os.getenv("EMAIL_SENDGRID_ENDPOINT", "https://api.sendgrid.com/v3/mail/send")
    try:
        async with httpx.AsyncClient(timeout=10, trust_env=False) as client:
            response = await client.post(endpoint, json=payload, headers={"Authorization": "Bearer " + key})
        if response.is_success:
            return "sent", response.headers.get("X-Message-Id", ""), 0
        if response.status_code == 429 or response.status_code >= 500:
            delay = response.headers.get("Retry-After", "")
            return "retry", None, int(delay) if delay.isdigit() else 0
        return "failed", None, 0
    except (httpx.ConnectError, httpx.ConnectTimeout):
        return "retry", None, 0
    except httpx.HTTPError:
        return "unknown", None, 0


async def warnings(db, demo, at, catalog):
    days = retention()
    if days < 5:
        return 0
    cfg = await db.operatorEmailConfigurations.find_one({"_id": "global", "enabled": True, "providerId": "sendgrid"})
    if not cfg or not cfg.get("credential"):
        return 0
    rows = db.accountDeletionWarnings
    ts = stamp(at)
    await rows.update_many(
        {"baseGroupId": None, "status": "sending", "startedAtIso": {"$lt": stamp(at - timedelta(seconds=120))}},
        {"$set": {"status": "unknown"}},
    )
    due = {"baseGroupId": None, "status": "retry", "nextAttemptAtIso": {"$lte": ts}, "attemptCount": {"$lt": 4}}
    window = {"$gt": stamp(at - timedelta(days=days)), "$lte": stamp(at - timedelta(days=days - 5))}
    query = {
        "profileStatus": "deleted",
        "deletedAtIso": window,
        "$expr": {"$ne": ["$deletedAtIso", {"$ifNull": ["$deletionWarningFor", ""]}]},
    }
    labels = brand = None
    sent = 0

    async def deliver(claim):
        nonlocal sent, labels, brand
        uid, episode, n = claim["userId"], claim["deletedAtIso"], claim["attemptCount"]
        match = {"userId": uid, "deletedAtIso": episode}
        purge_at = datetime.fromisoformat(episode) + timedelta(days=days)
        user = await db.users.find_one({**match, "profileStatus": "deleted"}, {"name": 1, "email": 1})
        state, external, delay = "cancelled", None, 0
        if user and purge_at > at:
            if labels is None:
                labels = (await catalog.load("en"))["data"]
                brand = (
                    await db.deploymentConfigurations.find_one({"_id": "deployment-configuration"}, {"branding": 1})
                )["branding"]
            state, external, delay = await send(
                db, demo, cfg, brand, labels, uid, episode, text(user, "email"), text(user, "name"), purge_at
            )
        end = datetime.now(UTC)
        if state == "retry" and n >= 4:
            state = "failed"
        fields = {"status": state, "providerMessageId": external, "finishedAtIso": stamp(end)}
        if state == "retry":
            backoff = max(1, int(os.getenv("EMAIL_ACCOUNT_WARNING_INITIAL_RETRY_DELAY_SECONDS", "60"))) << (n - 1)
            fields["nextAttemptAtIso"] = stamp(min(purge_at, end + timedelta(seconds=max(backoff, delay))))
        await rows.update_one({"_id": claim["_id"], "status": "sending", "attemptCount": n}, {"$set": fields})
        await db.users.update_one(match, {"$set": {"deletionWarningFor": episode}})
        sent += int(state == "sent")

    async for r in rows.find(due).sort([("nextAttemptAtIso", 1), ("_id", 1)]).limit(100):
        claim = await rows.find_one_and_update(
            {**due, "_id": r["_id"], "attemptCount": r["attemptCount"]},
            {
                "$set": {"status": "sending", "startedAtIso": ts},
                "$inc": {"attemptCount": 1},
                "$unset": {"nextAttemptAtIso": ""},
            },
            return_document=ReturnDocument.AFTER,
        )
        if claim:
            await deliver(claim)
    async for u in (
        db.users.find(query, {"userId": 1, "deletedAtIso": 1}).sort([("deletedAtIso", 1), ("userId", 1)]).limit(100)
    ):
        uid, episode = u["userId"], u["deletedAtIso"]
        claim = {
            "_id": uid + ":" + episode,
            "baseGroupId": None,
            "userId": uid,
            "deletedAtIso": episode,
            "status": "sending",
            "startedAtIso": ts,
            "attemptCount": 1,
        }
        prior = await rows.find_one_and_update({"_id": claim["_id"]}, {"$setOnInsert": claim}, upsert=True)
        if not prior:
            await deliver(claim)
        elif prior.get("status") != "sending":
            await db.users.update_one(
                {"userId": uid, "deletedAtIso": episode}, {"$set": {"deletionWarningFor": episode}}
            )
    return sent
