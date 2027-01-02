import unittest
from unittest.mock import AsyncMock, MagicMock, patch

from base.domain.notifications import releases


class ReleaseNotificationTest(unittest.IsolatedAsyncioTestCase):
    @patch.object(releases, "emails", ["operator@example.org"])
    async def test_only_primary_operators_are_checked_for_prior_delivery(self):
        db = MagicMock()
        db.users.find.return_value.__aiter__.return_value = [
            {"userId": "child", "workspaceGroupId": "g"}, {}, {"userId": "owner", "workspaceGroupId": " "},
        ]
        db.notificationOutbox.find_one = AsyncMock(return_value={"_id": "existing"})
        await releases.notify(None, None, " ")
        await releases.notify(None, db, "v2")
        query, fields = db.users.find.call_args.args
        self.assertEqual(query, {"email": {"$in": ["operator@example.org"]}, "operator": True, "status": {"$ne": "D"}})
        self.assertEqual(fields["workspaceGroupId"], 1)
        db.notificationOutbox.find_one.assert_awaited_once_with({"_id": "role:release-available:v2:owner"}, {"_id": 1})

    @patch.object(releases, "emails", ["operator@example.org"])
    @patch.object(releases.settings, "demo_realm", True)
    @patch.object(releases.events, "enqueue", new_callable=AsyncMock)
    async def test_release_snapshots_brand_and_devices_with_one_inbox_increment(self, enqueue):
        db, demo, state = MagicMock(), MagicMock(), MagicMock()
        state.real, state.demo = db, demo
        catalog = MagicMock()
        catalog.load = AsyncMock(return_value={"data": {
            "notification.kind.release-available.title": "New version",
            "notification.kind.release-available.message": "Version {releaseVersion}",
        }})
        state.catalogs = {db: catalog, demo: catalog}
        operator = dict(userId="owner", locationCoordinates=dict(latitude=1, longitude=2),
                        devices=[dict(deviceId="phone", firebaseToken="secret", notificationsEnabled=True)])
        config = dict(firebase={"active": True}, branding=dict(productName=" Community ", logoUrl="/brand", revision=4))
        for store in [db, demo]:
            store.users.find.return_value.__aiter__.return_value = [operator]
            store.users.update_one = AsyncMock()
            store.deploymentConfigurations.find_one = AsyncMock(return_value=config)
            store.notificationOutbox.find_one = AsyncMock(return_value=None)
            store.notificationOutbox.update_one = AsyncMock(return_value=MagicMock(upserted_id="q"))
            store.userNotifications.update_one = AsyncMock(return_value=MagicMock(upserted_id="id"))
        await releases.notify(state, db, "v3")
        cfg = db.deploymentConfigurations.find_one.await_args.args[1]
        self.assertEqual(cfg["branding"], 1)
        item = db.notificationOutbox.update_one.await_args.args[1]["$setOnInsert"]
        data = item["payload"]
        self.assertEqual(data["productName"], "Community")
        self.assertEqual(data["productBrandingRevision"], "4")
        self.assertEqual((data["icon"], data["badge"]), ("/brand", "/brand"))
        self.assertEqual(data["roleTarget"], "updates")
        self.assertEqual(data["recipientScope"], "app-admin:operator")
        self.assertEqual(item["clickUrl"], "/operator?notificationTarget=updates")
        self.assertRegex(item["firebaseDevices"]["owner"]["phone"], "^[a-f0-9]{64}$")
        inbox = db.userNotifications.update_one.await_args.args[1]["$setOnInsert"]
        self.assertEqual(inbox["message"], "Version v3")
        self.assertEqual(inbox["outboxId"], "role:release-available:v3:owner")
        db.deploymentConfigurations.find_one.return_value = None
        db.userNotifications.update_one.return_value.upserted_id = None
        await releases.notify(state, db, "old")
        self.assertNotIn("icon", db.notificationOutbox.update_one.await_args.args[1]["$setOnInsert"]["payload"])
        db.notificationOutbox.update_one.return_value.upserted_id = None
        await releases.notify(state, db, "lost")
        self.assertEqual(db.userNotifications.update_one.await_count, 2)
        db.users.update_one.assert_awaited_once_with({"userId": "owner"}, {"$inc": {"activities.notifications": 1}})
        enqueue.assert_not_awaited()
        await releases.notify(state, demo, "demo")
        enqueue.assert_awaited_once_with(demo, operator, "role:release-available:demo:owner")
        item = demo.notificationOutbox.update_one.await_args.args[1]["$setOnInsert"]
        self.assertFalse(item["firebaseDeliveryRequested"])
        self.assertEqual(item["firebaseDevices"]["owner"], {})
        db.deploymentConfigurations.find_one.return_value = {"firebase": {"active": "false"}}
        with patch.dict("os.environ", FIREBASE_ENABLED="false"):
            await releases.notify(state, db, "invalid")
        self.assertFalse(db.notificationOutbox.update_one.await_args.args[1]["$setOnInsert"]["firebaseDeliveryRequested"])
        with patch.dict("os.environ", FIREBASE_ENABLED="TRUE"):
            await releases.notify(state, db, "startup")
        item = db.notificationOutbox.update_one.await_args.args[1]["$setOnInsert"]
        self.assertRegex(item["firebaseDevices"]["owner"]["phone"], "^[a-f0-9]{64}$")

        catalog.load.reset_mock()
        db.users.find.return_value.__aiter__.return_value = [operator, dict(userId="other")]
        await releases.notify(state, db, "two")
        catalog.load.assert_awaited_once_with("en")
        self.assertEqual(db.notificationOutbox.update_one.await_args.args[0]["_id"], "role:release-available:two:other")
