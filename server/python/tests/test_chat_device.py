import json
import unittest
from types import SimpleNamespace
from unittest.mock import AsyncMock, MagicMock, call

from pymongo.errors import OperationFailure
from starlette.exceptions import HTTPException
from starlette.requests import Request

from base.common.bootstrap import name_uuid
from base.domain.accounts.devices import devices, remove_rejected_device

PHONE = {"deviceId": "phone", "firebaseToken": "one"}
OTHER = {"deviceId": "second", "huaweiToken": "two"}
LIMIT = "😀" * 4094


def user(*rows):
    return {"_id": 42, "devices": list(rows)}


class ChatDeviceTests(unittest.IsolatedAsyncioTestCase):
    def setUp(self):
        self.owner = {"userId": "b"}
        self.users = MagicMock()
        self.users.find_one = AsyncMock(return_value=user(PHONE, OTHER))
        self.users.update_one = AsyncMock(return_value=SimpleNamespace(matched_count=1))

    async def send(self, payload, method="POST", query=b""):
        body = payload if isinstance(payload, bytes) else json.dumps(payload).encode()
        app = SimpleNamespace(state=SimpleNamespace(real=SimpleNamespace(users=self.users)))
        req = Request({
            "type": "http", "method": method, "path": "/activities/chats/devices", "query_string": query,
            "headers": [], "state": {"delegated": self.owner}, "app": app,
        }, AsyncMock(return_value={"type": "http.request", "body": body}))
        try:
            return (await devices(req)).status_code
        except HTTPException as error:
            return error.status_code

    async def test_invalid_requests_and_empty_owners_skip_storage(self):
        for body in [
            b"", b"{} {}", [], 1, {"deviceId": 7}, {"notificationsEnabled": "false"},
            {"firebaseToken": "one", "huaweiToken": "two"}, {"firebaseToken": "hms:x"}, {"firebaseToken": "ios:x"},
            {"huaweiToken": "two"}, {"platform": "huawei-native", "firebaseToken": "one"},
            {"platform": "ios-native", "firebaseToken": LIMIT + "x"},
            {"platform": "huawei-native", "huaweiToken": LIMIT + "x"},
        ]:
            self.assertEqual(await self.send(body), 400)
        for body in [None, {}, {"deviceId": " "}]:
            self.assertEqual(await self.send(body), 200)
        self.assertEqual(await self.send(b"", "DELETE", b"huaweiToken=two"), 200)
        self.owner.clear()
        self.assertEqual(await self.send(PHONE), 200)
        self.users.find_one.assert_not_called()

    async def test_registration_retries_and_preserves_a_concurrent_registration(self):
        current = user(None, OTHER, PHONE)
        self.users.find_one.side_effect = [user(PHONE), current, current, {"_id": 42}]
        self.users.update_one.side_effect = [SimpleNamespace(matched_count=n) for n in (0, 1, 1, 1)]
        self.assertEqual(await self.send({
            "userId": "other", "deviceId": " phone ", "firebaseToken": " two ",
            "platform": " ios-native ", "notificationsEnabled": False,
        }), 200)
        self.assertEqual(self.users.find_one.await_args_list, [call({"userId": "b"}, {"devices": 1})] * 2)
        match, update = self.users.update_one.await_args.args
        self.assertEqual(match, current)
        ts = update["$set"]["devices"][2]["lastSeenAtIso"]
        self.assertTrue(ts)
        self.assertEqual(update, {"$set": {"devices": [None, OTHER, {
            "deviceId": "phone", "firebaseToken": "two", "platform": "ios-native", "notificationsEnabled": False,
            "lastRegisteredAtIso": ts, "lastSeenAtIso": ts,
        }]}})
        self.assertEqual(await self.send({"platform": "huawei-native", "huaweiToken": " two "}), 200)
        rows = self.users.update_one.await_args.args[1]["$set"]["devices"]
        self.assertEqual(len(rows), 3)
        self.assertEqual(rows[1]["deviceId"], name_uuid("hms:two"))
        self.assertEqual(rows[1]["huaweiToken"], "two")
        self.assertTrue(rows[1]["notificationsEnabled"])
        self.assertEqual(await self.send({"platform": "ios-native", "firebaseToken": LIMIT}), 200)
        match, update = self.users.update_one.await_args.args
        self.assertIsNone(match["devices"])
        self.assertEqual(update["$set"]["devices"][0]["firebaseToken"], LIMIT)

    async def test_opt_out_rechecks_the_token_after_rotation_and_prefers_body(self):
        query = b"deviceId=phone&firebaseToken=one"
        current = user(PHONE, OTHER)
        self.users.find_one.side_effect = [current, user(dict(PHONE, firebaseToken="new")), current, user(None, PHONE)]
        self.users.update_one.side_effect = [SimpleNamespace(matched_count=n) for n in (0, 1, 1)]
        self.assertEqual(await self.send(b"", "DELETE", query), 200)
        self.users.update_one.assert_awaited_once_with(current, {"$set": {"devices": [OTHER]}})
        self.assertEqual(await self.send({"huaweiToken": "two"}, "DELETE", query), 200)
        self.users.update_one.assert_awaited_with(current, {"$set": {"devices": [PHONE]}})
        self.assertEqual(await self.send({"deviceId": "phone"}, "DELETE"), 200)
        self.users.update_one.assert_awaited_with(user(None, PHONE), {"$set": {"devices": []}})

    async def test_missing_profile_and_storage_errors(self):
        self.users.find_one.side_effect = [
            None, user({"firebaseToken": "f", "huaweiToken": "h"}), user(), OperationFailure("read"),
        ]
        self.assertEqual(await self.send(PHONE), 200)
        self.assertEqual(await self.send(PHONE), 503)
        self.users.update_one.side_effect = OperationFailure("write")
        self.assertEqual(await self.send(PHONE), 503)
        self.assertEqual(await self.send(PHONE, "DELETE"), 503)

    async def test_late_provider_rejection_is_scoped_to_the_original_delivery_platform(self):
        absent = {"$in": [None, ""]}
        for address, match in [
            ("ios:x", {"firebaseToken": "x", "huaweiToken": absent, "platform": "ios-native"}),
            ("x", {"firebaseToken": "x", "huaweiToken": absent, "platform": {"$ne": "ios-native"}}),
            ("hms:x", {"huaweiToken": "x", "firebaseToken": absent}),
        ]:
            await remove_rejected_device(self.users, "b", "phone", address)
            self.users.update_one.assert_awaited_with(
                {"userId": "b"}, {"$pull": {"devices": {"deviceId": "phone", **match}}}
            )
