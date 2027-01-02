import asyncio
import unittest
import hashlib
from unittest.mock import AsyncMock, MagicMock, patch

from base.domain.notifications.chat import delivery_devices, devices, notify, notify_access, refresh


class ChatNotificationTests(unittest.IsolatedAsyncioTestCase):
    async def test_refresh_renews_the_same_connection_until_cancelled(self):
        with (
            patch("base.domain.notifications.chat.asyncio") as loop,
            patch("base.domain.notifications.chat.presence", new_callable=AsyncMock) as presence,
        ):
            loop.sleep = AsyncMock(side_effect=[None, asyncio.CancelledError()])
            with self.assertRaises(asyncio.CancelledError):
                await refresh(self.req, "room", "owner", "socket")
            self.assertEqual([call.args for call in loop.sleep.await_args_list], [(30,), (30,)])
            presence.assert_awaited_once_with(self.req, "room", "owner", "socket", "join")

    def test_only_valid_destinations_at_finite_coordinates_reach_delivery(self):
        active = {"notificationsEnabled": True}
        rows = [
            None, False, {}, dict(active, huaweiToken="h", firebaseToken="f"),
            dict(active, firebaseToken="ios:internal"), dict(active, huaweiToken="x" * 8189),
            dict(active, deviceId=" d ", firebaseToken=" valid ", platform=" ios-native "),
            dict(active, deviceId="second", huaweiToken=" two "),
            dict(active, deviceId="third", firebaseToken="three"),
        ]

        def selected(longitude):
            return list(devices({"devices": rows, "locationCoordinates": {"latitude": 0, "longitude": longitude}}))

        self.assertEqual(selected(2.5), [("d", "ios:valid"), ("second", "hms:two"), ("third", "three")])
        for invalid in [None, "1", True, float("inf"), float("nan")]:
            self.assertEqual(selected(invalid), [])
        self.assertEqual(list(devices({"locationCoordinates": "unknown"})), [])
        self.assertEqual(list(devices({"locationCoordinates": {"latitude": 1, "longitude": 2}})), [])

    def setUp(self):
        self.req = MagicMock(headers={"x-app-session-kind": "demo"}, query_params={})
        self.db = db = self.req.app.state.demo
        redis = self.req.app.state.redis
        redis.time = AsyncMock(return_value=(1000, 0))
        redis.pipeline.return_value.execute = AsyncMock(return_value=[0, [b"online:" + b"x" * 36]])
        db.deploymentConfigurations.find_one = AsyncMock(return_value=dict(branding=dict(logoUrl="logo")))
        db.users.find.return_value.__aiter__.return_value = [
            dict(userId="me", blockedUserIds=["blocked"]), dict(userId="blocked"),
            dict(userId="other", blockedUserIds=["me"]), dict(userId="offline", accountUserId="parent"),
            dict(userId="online"),
        ]
        db.notificationOutbox.find_one = AsyncMock(return_value=None)
        self.insert = db.notificationOutbox.insert_one = AsyncMock()
        db.users.update_many = AsyncMock()
        db.userNotifications.bulk_write = AsyncMock()
        self.event = dict(senderId="me", senderName=" Ada ", id="m 1", sentAtIso="2026-01-01T01:00:00+01:00")
        self.rooms = [dict(ownerUserId="me", memberIds=[" offline ", "offline", "online", "other", "blocked", None, ""])]

    @patch.dict("os.environ", MYSCOUTEE_NOTIFICATIONS_MULTICAST_THRESHOLD="4", MYSCOUTEE_NOTIFICATIONS_COLLAPSE_WINDOW_SECONDS="0")
    async def test_pending_merge_keeps_retry_and_device_choices_and_counts_only_new_entries(self):
        self.db.users.find.return_value.__aiter__.return_value.append(dict(userId="second"))
        rooms = [dict(ownerUserId="offline", memberIds=["second"])]
        outbox = self.db.notificationOutbox
        outbox.find_one.return_value = dict(_id="old", recipientUserIds=["parent"], nextRetryAt="later",
                                             firebaseDeliveryRequested=False)
        merge = outbox.find_one_and_update = AsyncMock(return_value=dict(_id="old", syncKey="prior"))
        bulk = self.db.userNotifications.bulk_write
        bulk.return_value.upserted_ids = {1: "new"}
        await notify(self.req, "room", rooms, self.event)
        query = outbox.find_one.await_args.args[0]
        self.assertRegex(query["collapseKey"], "^chat-message:chat:room:chat-members:[a-f0-9]{64}$")
        self.assertEqual(query["status"], "pending")
        self.assertEqual(outbox.find_one.await_args.kwargs["sort"], [("createdDate", 1)])
        match, stages = merge.await_args.args
        self.assertEqual(match, {"_id": "old", "status": "pending"})
        self.assertTrue(merge.await_args.kwargs["return_document"])
        fields = stages[0]["$set"]
        self.assertEqual(fields["updatedDate"], query["createdDate"]["$gte"])
        self.assertEqual(fields["updatedUser"], {"$literal": "me"})
        self.assertEqual(fields["nextRetryAt"], "later")
        self.assertEqual(fields["firebaseDevices"]["$mergeObjects"][0]["$literal"], {"second": {}})
        self.assertEqual(fields["recipientUserIds"]["$setUnion"][1]["$literal"], ["parent", "second"])
        self.assertEqual(stages[1]["$set"]["deliveryStrategy"]["$cond"], [
            {"$gte": [{"$size": "$recipientUserIds"}, 4]}, "multicast", "direct",
        ])
        self.assertEqual(bulk.await_args.args[0][0]._filter, {"syncKey": "prior:parent"})
        self.assertEqual(self.db.users.update_many.await_args.args[0]["userId"]["$in"], ["second"])
        outbox.find_one.return_value = dict(_id="old", deliveryStrategy="topic")
        merge.return_value = dict(_id="old")
        bulk.return_value.upserted_ids = {}
        await notify(self.req, "room", rooms, self.event)
        stages = merge.await_args.args[1]
        self.assertEqual(len(stages), 1)
        self.assertNotIn("firebaseDevices", stages[0]["$set"])
        self.assertEqual(bulk.await_args.args[0][0]._filter, {"syncKey": "old:parent"})
        self.db.users.update_many.assert_awaited_once()
        self.insert.assert_not_awaited()
        merge.return_value = None
        await notify(self.req, "room", rooms, self.event)
        self.assertNotEqual(self.insert.await_args.args[0]["syncKey"], "prior")
        merge.side_effect = RuntimeError("offline")
        with self.assertRaisesRegex(RuntimeError, "offline"):
            await notify(self.req, "room", rooms, self.event)
        self.insert.assert_awaited_once()

    async def test_workspace_links_follow_child_profile_before_resolving_parent(self):
        profiles = self.db.users.find.return_value.__aiter__.return_value
        child = next(u for u in profiles if u["userId"] == "offline")
        child["workspaceGroupId"] = " team +~* "
        await notify(self.req, "room", self.rooms, self.event)
        target = "/game?chatId=room&messageId=m+1&workspaceGroupId=team+%2B~%2A"

        def inbox():
            return self.db.userNotifications.bulk_write.await_args.args[0][0]._doc["$setOnInsert"]

        self.assertEqual(self.insert.await_args.args[0]["clickUrl"], target)
        self.assertEqual(inbox()["actionPath"], target)
        self.assertEqual(inbox()["payload"]["workspaceGroupId"], "team +~*")
        self.assertEqual(inbox()["recipientUserId"], "parent")
        profiles.append(dict(userId="sibling", accountUserId="parent", workspaceGroupId="another"))
        await notify(self.req, "room", [dict(ownerUserId="sibling", memberIds=["offline"])], self.event)
        self.assertEqual(self.insert.await_args.args[0]["recipientUserIds"], ["parent"])
        self.assertNotIn("workspaceGroupId", inbox()["payload"])
        self.assertEqual(inbox()["actionPath"], "/game?chatId=room&messageId=m+1")
        row = dict(_id="pair", version=0, status="pending", requestedAtIso="request")
        session = object()
        await notify_access(self.req, session, row, "me", child)
        self.assertIs(self.db.deploymentConfigurations.find_one.await_args.kwargs["session"], session)
        self.assertIs(self.insert.await_args.kwargs["session"], session)
        self.assertEqual(inbox()["actionPath"], "/game?workspaceGroupId=team+%2B~%2A")
        self.assertEqual(inbox()["kind"], "contact-chat-requested")
        row.update(version=1, status="approved", decidedAtIso="decision")
        await notify_access(self.req, object(), row, "me", dict(userId="parent"))
        self.assertEqual(inbox()["kind"], "contact-chat-approved")
        self.assertEqual(inbox()["createdDate"], "decision")
        self.assertEqual(inbox()["actionPath"], "/game")

    @patch.dict("os.environ", {"HUAWEI_PUSH_CLIENT_ID": ""})
    async def test_device_snapshot_uses_only_registered_ids_and_enabled_providers(self):
        parent = dict(userId="parent", locationCoordinates=dict(latitude=0, longitude=0), devices=[
            dict(notificationsEnabled=True, deviceId="0", huaweiToken="one"),
            dict(notificationsEnabled=True, deviceId="web", firebaseToken="two"),
            dict(notificationsEnabled=True, deviceId=" ", firebaseToken="unused"),
        ])
        self.assertEqual(delivery_devices(parent, False, True), {"0": hashlib.sha256(b"hms:one").hexdigest()})
        self.assertEqual(delivery_devices(parent, False, False), {})
        self.db.users.find.return_value.__aiter__.return_value.append(parent)
        self.db.deploymentConfigurations.find_one.return_value = {"firebase": {"active": True}}
        await notify(self.req, "room", self.rooms, self.event)
        self.assertEqual(self.insert.await_args.args[0]["firebaseDevices"], {"parent": {}})
        self.req.app.state.real = self.db
        self.req.headers.clear()
        for rooms in [self.rooms, [dict(ownerUserId="parent")]]:
            await notify(self.req, "room", rooms, self.event)
            row = self.insert.await_args.args[0]
            self.assertTrue(row["firebaseDeliveryRequested"])
            self.assertEqual(row["firebaseDevices"], {"parent": {"web": hashlib.sha256(b"two").hexdigest()}})

        self.db.deploymentConfigurations.find_one.return_value = {"firebase": {"active": "false"}}
        await notify(self.req, "room", self.rooms, self.event)
        self.assertFalse(self.insert.await_args.args[0]["firebaseDeliveryRequested"])

    async def test_previews_and_offline_account_delivery(self):
        for text, preview in [
            ("x" * 140, "x" * 140),
            ("x" * 141, "x" * 137 + "..."),
            ("x" * 136 + "😀abc", "x" * 136 + "�..."),
        ]:
            await notify(self.req, "room +~*", self.rooms, dict(self.event, text=text, senderImageUrl=" icon "))
            row = self.insert.await_args.args[0]
            self.assertEqual(row["recipientUserIds"], ["parent"])
            self.assertEqual(row["title"], "Ada")
            self.assertEqual(row["body"], "Ada: " + preview)
            self.assertEqual(row["payload"]["text"], text)
            self.assertEqual(row["payload"]["timestampMillis"], "1767225600000")
            self.assertEqual(row["iconUrl"], "icon")
            self.assertEqual(row["clickUrl"], "/game?chatId=room+%2B~%2A&messageId=m+1")
            self.assertEqual(self.db.users.update_many.await_args.args[0]["userId"]["$in"], ["parent"])
        self.assertEqual(self.insert.await_count, 3)
        self.assertEqual(self.db.userNotifications.bulk_write.await_count, 3)

    async def test_missing_fields_empty_audiences_and_storage_failures(self):
        for uid in ("me", "online", "blocked", "other"):
            await notify(self.req, "room", [dict(ownerUserId=uid)], self.event)
        await notify(self.req, "room", self.rooms, dict(self.event, senderGender=" SYSTEM "))
        self.insert.assert_not_awaited()
        for name, text, ts, expected in [
            ("Ada", "", "bad", "Ada sent a message."),
            ("", "hello", "1970-01-01T00:00:00.000999Z", "hello"),
            ("", "", "", "New chat message"),
        ]:
            await notify(self.req, "room", self.rooms, dict(self.event, senderName=name, text=text, sentAtIso=ts))
            row = self.insert.await_args.args[0]
            self.assertEqual(row["body"], expected)
            self.assertEqual(row["title"], name or "Chat")
            self.assertEqual(row["iconUrl"], "logo")
            self.assertNotIn("timestampMillis", row["payload"])
        self.insert.side_effect = RuntimeError("offline")
        with self.assertRaisesRegex(RuntimeError, "offline"):
            await notify(self.req, "room", self.rooms, self.event)
