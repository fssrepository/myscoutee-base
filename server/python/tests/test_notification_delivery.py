import json
import os
import unittest
from tempfile import NamedTemporaryFile

import httpx
from datetime import UTC, datetime
from unittest.mock import AsyncMock, MagicMock, patch

from base.domain.notifications.chat import delivery_devices
from base.domain.platform.credentials import seal
from base.domain.platform.firebase import Firebase
from base.domain.notifications.delivery import apple_alert, deliver, huawei, messaging, push_payload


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

    @patch.dict(os.environ, HUAWEI_PUSH_CLIENT_ID="-", HUAWEI_PUSH_CLIENT_SECRET=" ")
    @patch("base.domain.notifications.delivery._grant", None)
    async def test_huawei_requires_valid_grant_and_consistent_report(self):
        requests, replies = [], []

        def post(request):
            requests.append(request)
            reply = replies.pop(0)
            return reply if isinstance(reply, httpx.Response) else httpx.Response(200, json=reply)

        async with httpx.AsyncClient(transport=httpx.MockTransport(post)) as client:
            async def send():
                return await huawei(client, "phone", {"title": "News", "body": "Hello"})

            for app in ("-", "١", " 123 "):
                os.environ["HUAWEI_PUSH_CLIENT_ID"] = app
                with self.assertRaises(ValueError):
                    await send()
            self.assertFalse(requests)
            os.environ["HUAWEI_PUSH_CLIENT_SECRET"] = " private&secret "
            auth, ok = dict(access_token="old", expires_in="3600"), dict(code="80000000")
            for bad in [{}, dict(auth, access_token=" "), dict(auth, access_token="x\n"),
                        *[dict(auth, expires_in=v) for v in ("x", 0, "١", 2147483648)],
                        httpx.Response(200, content=b"x" * 1048577), httpx.Response(201)]:
                replies.append(bad)
                with self.assertRaises(ValueError):
                    await send()
            requests.clear()
            replies.extend([dict(auth, expires_in=60), ok, auth, ok, dict(code="80300007")])
            self.assertTrue(await send())
            self.assertTrue(await send())
            self.assertFalse(await send())
            self.assertEqual(len(requests), 5)
            self.assertEqual(requests[0].content, b"grant_type=client_credentials&client_id=123&client_secret=private%26secret")
            self.assertEqual(requests[1].headers["Authorization"], "Bearer old")
            self.assertEqual(json.loads(requests[1].content)["message"], {"token": ["phone"], "android": {
                "notification": dict(title="News", body="Hello", click_action={"type": 3}, foreground_show=False)}})
            report = dict(failure=1, success=0, illegal_tokens=["phone"])
            for change in (dict(failure=True), dict(failure=2), dict(success=False), dict(success=1),
                           dict(illegal_tokens=None), dict(illegal_tokens=[]), dict(illegal_tokens=["other"])):
                replies.append(dict(code="80100000", msg=json.dumps(dict(report, **change))))
                with self.assertRaises(ValueError):
                    await send()
            replies.append(dict(code="80100000", msg=json.dumps(report)))
            self.assertFalse(await send())
            for rejected in (dict(code="80200001"), httpx.Response(401)):
                replies.extend([rejected, dict(auth, access_token="new"), ok])
                with self.assertRaises(ValueError):
                    await send()
                self.assertTrue(await send())
                self.assertEqual(requests[-1].headers["Authorization"], "Bearer new")
            self.assertFalse(replies)

    def setUp(self):
        self.at = datetime(2026, 1, 1, 12, tzinfo=UTC)
        self.db = MagicMock()
        self.rows = rows = self.db.notificationOutbox
        rows.update_many = AsyncMock()
        rows.update_one = AsyncMock()
        self.db.users.find.return_value.__aiter__.return_value = []

    @patch.dict(os.environ, NOTIFICATIONS_OUTBOX_BATCH_SIZE="1.5",
                MYSCOUTEE_NOTIFICATIONS_FIREBASE_WINDOW_START_HOUR="-2",
                MYSCOUTEE_NOTIFICATIONS_FIREBASE_WINDOW_END_HOUR="25")
    async def test_local_window_boundaries_and_bounded_firebase_overrides(self):
        self.queue()
        for start, end, hour, inside in [
            (8, 18, 7, False),
            (8, 18, 8, True),
            (8, 18, 18, False),
            (22, 6, 23, True),
            (22, 6, 5, True),
            (22, 6, 6, False),
            (22, 6, 12, False),
            (8, 8, 3, True),
            (0, 24, 23, True),
            (-1, 25, 12, True),
            (24, 24, 8, False),
            (24, 24, 23, True),
        ]:
            os.environ["NOTIFICATIONS_OUTBOX_DELIVERY_WINDOW_START_HOUR"] = str(start)
            os.environ["NOTIFICATIONS_OUTBOX_DELIVERY_WINDOW_END_HOUR"] = str(end)
            await deliver(self.db, False, datetime(2026, 1, 5, hour).astimezone())
            self.assertIs(self.rows.find.call_args.args[0].get("firebaseDeliveryRequested"), None if inside else False)
            self.rows.find.return_value.sort.return_value.limit.assert_called_with(50)
        os.environ.update(MYSCOUTEE_NOTIFICATIONS_FIREBASE_WINDOW_START_HOUR="8",
                          MYSCOUTEE_NOTIFICATIONS_FIREBASE_WINDOW_END_HOUR="15")
        for hour, inside in [(8, True), (15, False)]:
            await deliver(self.db, False, datetime(2026, 1, 5, hour).astimezone())
            self.assertIs(self.rows.find.call_args.args[0].get("firebaseDeliveryRequested"), None if inside else False)

    def queue(self, **items):
        cursor = self.rows.find.return_value.sort.return_value.limit.return_value
        cursor.__aiter__.return_value = [{}, {"_id": None}, {"_id": ""}, *[{"_id": key} for key in items]]
        self.rows.find_one_and_update = AsyncMock(side_effect=lambda f, *a, **k: items[f["_id"]])

    @patch.dict(os.environ, FIREBASE_ENABLED="false")
    async def test_active_deployment_supplies_messaging_even_with_file_access_disabled(self):
        with NamedTemporaryFile() as key:
            os.environ["OPERATOR_CONFIGURATION_MASTER_KEY_PATH"] = key.name
            key.write(b"a" * 64)
            key.flush()
            account = json.dumps(dict(type="service_account", project_id="mock", client_email="mock@example.org"))
            config = dict(active=True, projectId="mock",
                          messagingCredentialEnvelope=seal("firebase-messaging-credential", account))
            self.db.deploymentConfigurations.find_one = AsyncMock(return_value=dict(firebase=config))
            self.assertEqual((await messaging(self.db)).project, "mock")
            config["active"] = "false"
            with self.assertRaisesRegex(RuntimeError, "messaging is disabled"):
                await messaging(self.db)

    @patch("base.domain.notifications.delivery._grant", None)
    @patch.dict(os.environ, FIREBASE_ENABLED="true")
    @patch("base.domain.notifications.delivery.Path.read_text", return_value=json.dumps(
        dict(type="service_account", project_id="mock", client_email="mock@example.org")))
    @patch.object(Firebase, "access", new_callable=AsyncMock, return_value="mock")
    async def test_firebase_retry_preserves_devices_and_skips_confirmed_hashes(self, access, read):
        sent = []
        errors = dict(gone="UNREGISTERED", invalid="INVALID_ARGUMENT", other="OTHER")

        def post(request):
            if request.url.host == "oauth-login.cloud.huawei.com":
                return httpx.Response(200, json=dict(access_token="hms", expires_in=300))
            message = json.loads(request.content)["message"]
            if request.url.host == "push-api.cloud.huawei.com":
                self.assertEqual(message["token"], ["offline"])
                return httpx.Response(200, json=dict(code="80300007"))
            sent.append(message)
            token = message.get("token")
            if token == "retry":
                return httpx.Response(503, json={})
            if token in errors:
                return httpx.Response(400, json={"error": {"details": [{"errorCode": errors[token]}]}})
            return httpx.Response(200, json={"name": "projects/mock/messages/m"})

        user = dict(userId="owner", locationCoordinates=dict(latitude=1, longitude=2), devices=[
            dict(deviceId=str(i), firebaseToken=value, platform="ios-native" if i == 1 else "web", notificationsEnabled=True)
            for i, value in enumerate(["ok", "gone", "invalid", "other", "ok", "retry"])])
        self.db.deploymentConfigurations.find_one = AsyncMock(return_value=None)
        self.db.users.find.return_value.__aiter__.return_value = [user]
        self.db.users.update_one = AsyncMock()
        self.rows.update_one.return_value.matched_count = 1
        snapshot = delivery_devices(user, True, False)
        item = dict(firebaseDeliveryRequested=True, firebaseDevices={"owner": snapshot})
        self.queue(direct=item)
        client = httpx.AsyncClient
        with patch("httpx.AsyncClient", side_effect=lambda **kw: client(transport=httpx.MockTransport(post), **kw)):
            await deliver(self.db, False, self.at)
            self.assertEqual([msg["token"] for msg in sent], ["ok", "gone", "invalid", "other", "retry"])
            self.assertIn("apns", sent[1])
            removed = [call.args[1]["$pull"]["devices"] for call in self.db.users.update_one.await_args_list]
            self.assertEqual([d["firebaseToken"] for d in removed], ["gone", "invalid"])
            self.assertEqual(removed[0]["platform"], "ios-native")
            records = [call.args[1] for call in self.rows.update_one.await_args_list]
            self.assertEqual(records[-1]["$set"]["status"], "pending")
            self.assertEqual(records[3]["$set"], dict(tokenSuccessCount=1, tokenFailureCount=3))
            hashes = [record["$addToSet"]["completedPushHashes"] for record in records[:-1]]
            self.assertEqual(hashes, [snapshot[str(n)] for n in range(4)])
            item.update(records[3]["$set"], completedPushHashes=hashes)
            user["devices"][-1]["firebaseToken"] = "changed"
            await deliver(self.db, False, self.at)
            self.assertEqual(len(sent), 5)
            self.assertEqual(self.rows.update_one.await_args.args[1]["$set"]["status"], "sent")
            self.queue(lost=dict(firebaseDeliveryRequested=True, firebaseDevices={"owner": {"1": snapshot["1"]}}))
            self.rows.update_one.return_value.matched_count = 0
            await deliver(self.db, False, self.at)
            self.assertEqual(self.db.users.update_one.await_count, 2)
            self.assertEqual(self.rows.update_one.await_args.args[1]["$set"]["status"], "pending")
            self.rows.update_one.return_value.matched_count = 1
            os.environ["HUAWEI_PUSH_CLIENT_ID"] = "-"
            user["devices"] = [
                dict(deviceId="web", firebaseToken="retry", notificationsEnabled=True),
                dict(deviceId="next", firebaseToken="later", notificationsEnabled=True),
                dict(deviceId="hms", huaweiToken="offline", platform="huawei-native", notificationsEnabled=True),
                dict(deviceId="phone", firebaseToken="apple", platform="ios-native", notificationsEnabled=True),
            ]
            plan = delivery_devices(user, True, True)
            mixed = dict(firebaseDeliveryRequested=True, firebaseDevices={"owner": plan})
            self.queue(direct=mixed)
            sent.clear()
            await deliver(self.db, False, self.at)
            self.assertEqual([msg["token"] for msg in sent], ["retry", "apple"])
            self.assertEqual(self.rows.update_one.await_args_list[-2].args[1]["$addToSet"]["completedPushHashes"], plan["phone"])
            self.assertEqual(self.rows.update_one.await_args.args[1]["$set"]["status"], "pending")
            mixed.update(tokenSuccessCount=1, completedPushHashes=[plan["phone"]])
            await deliver(self.db, False, self.at)
            self.assertEqual([msg["token"] for msg in sent], ["retry", "apple", "retry"])
            os.environ.update(HUAWEI_PUSH_CLIENT_ID="456", HUAWEI_PUSH_CLIENT_SECRET="mock")
            self.queue(direct=dict(firebaseDeliveryRequested=True, firebaseDevices={"owner": {"hms": plan["hms"]}}))
            await deliver(self.db, False, self.at)
            self.assertEqual(self.rows.update_one.await_args.args[1]["$set"]["tokenFailureCount"], 1)
            self.assertEqual(self.db.users.update_one.await_args.args[1]["$pull"]["devices"]["huaweiToken"], "offline")
            user["devices"][0]["firebaseToken"] = user["devices"][1]["firebaseToken"]
            sent.clear()
            self.queue(legacy=dict(recipientUserIds=["owner"]))
            await deliver(self.db, False, self.at)
            self.assertEqual([msg["token"] for msg in sent], ["later"])
            counts = self.rows.update_one.await_args.args[1]["$set"]
            self.assertEqual((counts["tokenSuccessCount"], counts["tokenFailureCount"]), (1, 0))
            self.queue(topic=dict(deliveryStrategy="topic", topicName=" /topics/news "))
            await deliver(self.db, False, self.at)
            self.assertEqual(sent[-1]["topic"], "news")
            self.assertEqual(self.rows.update_one.await_args.args[1]["$set"]["tokenSuccessCount"], 1)
            os.environ["FIREBASE_ENABLED"] = "false"
            await deliver(self.db, False, self.at)
            self.assertEqual(self.rows.update_one.await_args.args[1]["$set"]["status"], "pending")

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

    @patch.dict(os.environ, MYSCOUTEE_NOTIFICATIONS_INITIAL_BACKOFF_SECONDS="3")
    async def test_missing_checkpoints_retry_and_storage_errors_propagate(self):
        partial = dict(tokenSuccessCount=1, recipientUserIds=["u"], pendingCounterTracked=True)
        self.queue(first=partial, last=dict(partial, retryCount=4))
        self.assertEqual(await deliver(self.db, False, self.at), 2)
        first, last = [c.args[1]["$set"] for c in self.rows.update_one.await_args_list]
        self.assertEqual((first["status"], first["retryCount"], first["pendingCounterTracked"]), ("pending", 1, True))
        delay = datetime.fromisoformat(first["nextRetryAt"]) - datetime.fromisoformat(first["updatedDate"])
        self.assertAlmostEqual(delay.total_seconds(), 3, delta=1)
        os.environ["MYSCOUTEE_NOTIFICATIONS_MAX_RETRIES"] = "0"
        await deliver(self.db, False, self.at)
        stopped = self.rows.update_one.await_args_list[-2].args[1]["$set"]
        self.assertEqual((stopped["status"], stopped["nextRetryAt"]), ("failed", None))
        self.assertEqual((last["status"], last["nextRetryAt"]), ("failed", None))
        await deliver(self.db, True, self.at)
        self.assertEqual(self.rows.update_one.await_args.args[1]["$set"]["status"], "sent")
        self.rows.update_one.side_effect = RuntimeError("finish")
        with self.assertRaisesRegex(RuntimeError, "finish"):
            await deliver(self.db, True, self.at)
        self.rows.find_one_and_update.side_effect = RuntimeError("claim")
        with self.assertRaisesRegex(RuntimeError, "claim"):
            await deliver(self.db, True, self.at)
