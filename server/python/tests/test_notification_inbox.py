import json
import unittest
from types import SimpleNamespace
from unittest.mock import AsyncMock, MagicMock

from pymongo.errors import OperationFailure
from starlette.exceptions import HTTPException
from starlette.requests import Request

from base.domain.notifications.inbox import preferences, read


class NotificationInboxTests(unittest.IsolatedAsyncioTestCase):
    def setUp(self):
        self.owner = {"userId": "owner"}
        self.database = MagicMock()
        self.database.users.update_one = AsyncMock()

    def request(self, payload, method="PUT", query=b"userId=other"):
        body = payload if isinstance(payload, bytes) else json.dumps(payload).encode()
        app = SimpleNamespace(state=SimpleNamespace(real=self.database))
        return Request({
            "type": "http", "method": method, "path": "/notifications/preferences", "query_string": query,
            "headers": [], "state": {"delegated": self.owner}, "app": app,
        }, AsyncMock(return_value={"type": "http.request", "body": body}))

    async def rejected(self, status, response):
        with self.assertRaises(HTTPException) as error:
            await response
        self.assertEqual(error.exception.status_code, status)

    async def test_preferences_require_authenticated_owner_and_boolean(self):
        for body in [b"{", b'{"muted":true} {}', {}, {"muted": "false"}, {"muted": 1}, {"muted": None}]:
            await self.rejected(400, preferences(self.request(body)))
        self.owner["userId"] = " "
        await self.rejected(401, preferences(self.request({"muted": True})))
        self.database.users.update_one.assert_not_awaited()

    async def test_preferences_do_not_trust_requested_user_or_hide_failed_writes(self):
        for muted in [True, False]:
            response = await preferences(self.request({"userId": "other", "muted": muted}))
            self.assertEqual(json.loads(response.body), {"muted": muted})
            self.database.users.update_one.assert_awaited_with(
                {"userId": "owner"}, {"$set": {"notificationPreferences.muted": muted}}
            )
        self.database.users.update_one.side_effect = OperationFailure("offline")
        await self.rejected(503, preferences(self.request({"muted": True})))

    def read(self, notification_id=" n "):
        request = self.request(b"", "POST")
        request.scope["path_params"] = {"id": notification_id}
        return read(request)

    async def test_only_first_read_decrements_and_sender_details_are_current(self):
        rows = self.database.userNotifications
        record = {"_id": "n", "senderUserId": "sender", "readAtIso": " now ", "revision": 4000000000,
                  "payload": {"senderName": " old ", "senderAvatarUrl": " /old "}}
        rows.find_one_and_update = AsyncMock(side_effect=[record, None])
        rows.find_one = AsyncMock(return_value=record)
        rows.count_documents = AsyncMock(side_effect=[4000000000, 4])
        senders = self.database.users.find.return_value
        senders.__aiter__.return_value = [{"userId": "sender", "name": " Ada ", "images": [None, " ", " /photo "]}]
        for name, image, count in [("Ada", "/photo", 2147483647), ("old", "/old", 4)]:
            data = json.loads((await self.read()).body)
            self.assertEqual(data["unreadCount"], count)
            item = data["notification"]
            self.assertEqual((item["senderName"], item["senderAvatarUrl"]), (name, image))
            self.assertEqual((item["readAtIso"], item["revision"], item["occurrenceCount"]), ("now", 4000000000, 1))
            senders.__aiter__.return_value = []
        visible = {"recipientUserId": "owner", "hiddenByBlock": {"$ne": True}}
        rows.find_one.assert_awaited_once_with({**visible, "_id": "n"})
        rows.count_documents.assert_awaited_with({**visible, "readAtIso": None}, session=None)
        for args, opts in rows.find_one_and_update.await_args_list:
            self.assertEqual(args[0], {**visible, "_id": "n", "readAtIso": None})
            fields = args[1][0]["$set"]
            self.assertEqual(fields["updatedUser"], {"$literal": "owner"})
            self.assertEqual(fields["revision"], {"$add": [{"$ifNull": ["$revision", 1]}, 1]})
            self.assertEqual(fields["readAtIso"], fields["updatedDate"])
            self.assertTrue(opts["return_document"])
        self.database.users.update_one.assert_awaited_once_with({"userId": "owner"}, {"$inc": {"activities.notifications": -1}})

    async def test_failed_or_missing_read_stops_before_another_decrement(self):
        rows = self.database.userNotifications
        failed = OperationFailure("offline")
        saved = {"_id": "n"}
        rows.find_one_and_update = AsyncMock(side_effect=[failed, None, None, None, None, saved])
        rows.find_one = AsyncMock(side_effect=[failed, None, saved, saved])
        rows.count_documents = AsyncMock(side_effect=[failed, 0])
        await self.rejected(400, self.read(" "))
        for status in [503, 503, 404, 503]:
            await self.rejected(status, self.read())
        notice = json.loads((await self.read()).body)["notification"]
        for field in ["senderName", "senderAvatarUrl", "senderUserId", "readAtIso"]:
            self.assertIsNone(notice[field])
        self.assertEqual(notice["revision"], 1)
        self.database.users.update_one.assert_not_awaited()
        self.database.users.update_one.side_effect = failed
        await self.rejected(503, self.read())
        self.database.users.update_one.assert_awaited_once()
