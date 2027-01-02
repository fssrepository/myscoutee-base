import unittest
from datetime import UTC, datetime
from unittest.mock import AsyncMock, MagicMock

from base.domain.notifications.delivery import apple_alert, deliver, push_payload


class NotificationDeliveryTest(unittest.IsolatedAsyncioTestCase):
    def test_push_uses_saved_brand_without_modifying_the_record(self):
        payload = dict(product_name=" Community ", product_logo_url="/brand.png", custom="kept",
                       icon="/assets/logo/heart.webp", badge="assets/logo/heart.png")
        saved = payload.copy()
        message = push_payload(dict(notificationType="chat-message", payload=payload))
        self.assertEqual(payload, saved)
        data, web = message["data"], message["webpush"]
        self.assertEqual(data["custom"], "kept")
        self.assertNotIn("body", data)
        self.assertEqual((data["icon"], data["badge"]), ("/brand.png", "/brand.png"))
        self.assertEqual(web["headers"]["Urgency"], "high")
        self.assertEqual(web["fcm_options"]["link"], "/game")
        self.assertEqual(web["notification"]["tag"], "chat-message")
        self.assertGreater(web["notification"]["timestamp"], 0)
        apple = apple_alert(message, "device")["apns"]
        self.assertEqual(apple["headers"]["apns-priority"], "10")
        self.assertEqual(apple["payload"]["aps"]["alert"],
                         {"title": "Community", "body": "You have a new notification."})
        news = push_payload(dict(notificationType="news", title="News", body="Message", iconUrl="/article.webp",
                                 clickUrl="/news", tag="release"))
        self.assertEqual(news["webpush"]["headers"]["Urgency"], "normal")
        self.assertEqual(news["data"], dict(type="news", title="News", body="Message", icon="/article.webp",
                                            url="/news", tag="release"))
        self.assertEqual(push_payload({})["data"], {"url": "/game"})

    def setUp(self):
        self.at = datetime(2026, 1, 1, 12, tzinfo=UTC)
        self.db = MagicMock()
        self.rows = rows = self.db.notificationOutbox
        rows.update_many = AsyncMock()
        rows.update_one = AsyncMock()
        self.db.users.find.return_value.__aiter__.return_value = []

    def queue(self, **items):
        cursor = self.rows.find.return_value.sort.return_value.limit.return_value
        cursor.__aiter__.return_value = [{}, {"_id": None}, {"_id": ""}, *[{"_id": key} for key in items]]
        self.rows.find_one_and_update = AsyncMock(side_effect=lambda f, *a, **k: items[f["_id"]])

    async def test_saved_devices_and_lost_claims(self):
        saved = dict(firebaseDeliveryRequested=True, recipientUserIds=["later"])
        self.queue(lost=None, missing=saved, empty=dict(saved, firebaseDevices={"later": {}}),
                   disabled={"firebaseDeliveryRequested": False},
                   selected=dict(saved, firebaseDevices={"other": {}, "owner": {"phone": "hash"}}),
                   old=dict(recipientUserIds=["legacy"], deliveryStrategy="topic", topicName=" "))
        self.assertEqual(await deliver(self.db, False, self.at), 5)
        self.assertEqual(self.rows.update_many.await_args.args[0],
                         {"baseGroupId": None, "status": "running", "lockedUntil": {"$lte": "2026-01-01T12:00:00.000Z"}})
        self.assertEqual(self.rows.find_one_and_update.await_count, 6)
        self.assertEqual([call.args[0]["userId"]["$in"] for call in self.db.users.find.call_args_list],
                         [["owner"], ["legacy"]])
        self.assertEqual(self.rows.update_one.await_count, 5)
        for call in self.rows.update_one.await_args_list:
            query, update = call.args
            self.assertEqual(query["status"], "running")
            self.assertTrue(query["lockedUntil"])
            self.assertEqual(update["$set"]["status"], "sent")
            self.assertFalse(update["$set"]["pendingCounterTracked"])
            self.assertEqual(update["$unset"], {"lockedUntil": "", "lastError": "", "completedPushHashes": ""})

    async def test_only_legacy_chat_rechecks_current_presence(self):
        redis = MagicMock()
        redis.time = AsyncMock(return_value=(1000, 0))
        tx = redis.pipeline.return_value
        tx.execute = AsyncMock(return_value=[0, [b"online:" + b"x" * 36]])
        chat = dict(notificationType="chat-message", recipientUserIds=["online", " offline ", "offline", None, ""])
        self.queue(fallback=dict(chat, payload={"chatId": "room"}),
                   explicit=dict(chat, entityId="other", recipientUserIds=["online"]),
                   missing=chat,
                   saved=dict(chat, entityId="room", firebaseDeliveryRequested=True, firebaseDevices={"online": {"d": "saved"}}))
        self.assertEqual(await deliver(self.db, False, self.at, redis), 4)
        self.assertEqual([call.args[0] for call in tx.zrange.call_args_list],
                         ["activities:chat:presence:real:room", "activities:chat:presence:real:other"])
        self.assertEqual([call.args[0]["userId"]["$in"] for call in self.db.users.find.call_args_list],
                         [["offline"], ["online", "offline"], ["online"]])

    async def test_missing_checkpoints_retry_and_storage_errors_propagate(self):
        partial = dict(tokenSuccessCount=1, recipientUserIds=["u"], pendingCounterTracked=True)
        self.queue(first=partial, last=dict(partial, retryCount=4))
        self.assertEqual(await deliver(self.db, False, self.at), 2)
        first, last = [c.args[1]["$set"] for c in self.rows.update_one.await_args_list]
        self.assertEqual((first["status"], first["retryCount"], first["pendingCounterTracked"]), ("pending", 1, True))
        self.assertTrue(first["nextRetryAt"])
        self.assertEqual((last["status"], last["nextRetryAt"]), ("failed", None))
        await deliver(self.db, True, self.at)
        self.assertEqual(self.rows.update_one.await_args.args[1]["$set"]["status"], "sent")
        self.rows.update_one.side_effect = RuntimeError("finish")
        with self.assertRaisesRegex(RuntimeError, "finish"):
            await deliver(self.db, True, self.at)
        self.rows.find_one_and_update.side_effect = RuntimeError("claim")
        with self.assertRaisesRegex(RuntimeError, "claim"):
            await deliver(self.db, True, self.at)
