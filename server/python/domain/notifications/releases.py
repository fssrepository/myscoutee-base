import json
import os
import re
from pathlib import Path

from base.domain.platform.credentials import firebase_enabled
from base.common.bootstrap import text
from base.domain.integrations import events, settings

from .chat import delivery_devices, huawei_credentials, notification_brand

fields = json.loads((Path(__file__).resolve().parents[3] / "resources/platform/release-notification.json").read_text())
emails = list(
    filter(
        None,
        re.split(
            r"[,;\s]+", (os.getenv("OPERATOR_USER", "") + " " + os.getenv("OPERATOR_BOOTSTRAP_EMAIL", "")).lower()
        ),
    )
)


async def notify(state, db, tag):
    if not emails or not (tag or "").strip():
        return
    labels = None
    where = {"email": {"$in": emails}, "operator": True, "status": {"$ne": "D"}}
    async for user in db.users.find(
        where, {"userId": 1, "workspaceGroupId": 1, "devices": 1, "locationCoordinates": 1, "integrationAccess": 1}
    ):
        uid = text(user, "userId")
        if not uid or text(user, "workspaceGroupId"):
            continue
        key = "role:release-available:" + tag + ":" + uid
        if await db.notificationOutbox.find_one({"_id": key}, {"_id": 1}):
            continue
        if labels is None:
            labels = (await state.catalogs[db].load("en"))["data"]
        title = labels[fields["notification_title_key"]]
        body = labels[fields["notification_message_key"]].replace("{releaseVersion}", tag)
        ts = settings.iso(settings.utc())
        cfg = (
            await db.deploymentConfigurations.find_one({"_id": "deployment-configuration"}, {"firebase.active": 1, "branding": 1})
            or {}
        )
        payload = dict(fields, **notification_brand(cfg.get("branding") or {}), releaseVersion=tag, title=title,
                       body=body, tag="release-available-" + tag, entityType="operator", entityId=tag,
                       recipientScope="app-admin:operator")
        if payload["productLogoUrl"]:
            payload["icon"] = payload["badge"] = payload["productLogoUrl"]
        firebase = db is state.real and (
            (cfg.get("firebase") or {}).get("active") is True or firebase_enabled()
        )
        huawei = db is state.real and huawei_credentials() is not None
        snapshot = delivery_devices(user, firebase, huawei)
        common = dict(
            title=title, payload=payload, createdDate=ts, updatedDate=ts, createdUser="operator", updatedUser="operator"
        )
        item = dict(
            common,
            syncKey=key,
            notificationType=fields["type"],
            entityType="operator",
            entityId=tag,
            recipientScope="app-admin:operator",
            recipientUserIds=[uid],
            deliveryStrategy="direct",
            firebaseDevices={uid: snapshot},
            firebaseDeliveryRequested=bool(firebase or huawei),
            body=body,
            clickUrl=fields["url"],
            tag=payload["tag"],
            collapseKey=key,
            status="pending",
            pendingCounterTracked=True,
            retryCount=0,
            nextRetryAt=ts,
            tokenSuccessCount=0,
            tokenFailureCount=0,
        )
        if not (await db.notificationOutbox.update_one({"_id": key}, {"$setOnInsert": item}, upsert=True)).upserted_id:
            continue
        inbox = dict(
            common,
            outboxId=key,
            recipientUserId=uid,
            kind=fields["type"],
            category="app-admin",
            message=body,
            sourceType="operator",
            sourceId=tag,
            actionPath=fields["url"],
            revision=1,
            occurrenceCount=1,
        )
        if (
            await db.userNotifications.update_one({"syncKey": key + ":" + uid}, {"$setOnInsert": inbox}, upsert=True)
        ).upserted_id:
            await db.users.update_one({"userId": uid}, {"$inc": {"activities.notifications": 1}})
        if db is (state.demo if settings.demo_realm else state.real):
            await events.enqueue(db, user, key)
