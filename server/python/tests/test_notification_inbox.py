import base64
import json
import unittest
from types import SimpleNamespace
from unittest.mock import AsyncMock, MagicMock

from pymongo.errors import OperationFailure
from starlette.exceptions import HTTPException
from starlette.requests import Request

from base.domain.notifications.inbox import inbox, preferences, read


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

    def page(self, query):
        return inbox(self.request(b"", "GET", query.encode()))

    async def test_invalid_page_limits_and_cursors_fail_before_storage(self):
        for raw in ["new", "new\nbad\nn", "new\n2026-03-01T10:00:00\nn", "new\n2026-02-30T00:00:00Z\nn",
                    "new\nnow\nn\nmore", "new\n2026-03-01T10:00:00Z\n ", "all\n2026-03-01T10:00:00Z\nn"]:
            token = base64.urlsafe_b64encode(raw.encode()).decode().rstrip("=")
            await self.rejected(400, self.page("cursor=" + token))
        for raw in ["bucket=invalid", "limit=abc", "cursor=x", "cursor==", "cursor=bad!"]:
            await self.rejected(400, self.page(raw))
        self.database.userNotifications.count_documents.assert_not_called()

    async def test_page_uses_timestamp_and_id_tie_breaker_inside_workspace(self):
        date = "2026-03-01T10:00:00.123456789Z"
        rows = self.database.userNotifications
        rows.count_documents = AsyncMock(side_effect=[2, 4000000000, 2, 4, 1, OperationFailure("offline")])
        query = rows.find.return_value.sort.return_value
        last = {"_id": "-", "createdDate": date}
        query.limit.return_value.to_list = AsyncMock(side_effect=[[{"_id": "0", "createdDate": date}, last], [last], []])
        first = json.loads((await self.page("bucket=ALL&workspace=main&limit=0")).body)
        self.assertEqual(first["unreadCount"], 2147483647)
        self.assertEqual(first["total"], 2)
        self.assertEqual(len(first["records"]), 1)
        self.assertEqual(first["nextCursor"], base64.urlsafe_b64encode(f"all\n{date}\n0".encode()).decode().rstrip("="))
        query.limit.assert_called_with(2)
        rows.find.assert_called_with({"recipientUserId": "owner", "hiddenByBlock": {"$ne": True}, "payload.workspaceGroupId": None})
        cursor = base64.urlsafe_b64encode(f" All \n{date}\n 0 ".encode()).decode()
        second = json.loads((await self.page("bucket=all&workspace=w&limit=99&cursor=" + cursor)).body)
        self.assertIsNone(second["nextCursor"])
        self.assertEqual(second["records"][0]["id"], "-")
        query.limit.assert_called_with(51)
        match = rows.find.call_args.args[0]
        self.assertEqual(match["payload.workspaceGroupId"], "w")
        self.assertEqual(match["$or"], [{"createdDate": {"$lt": date}}, {"createdDate": date, "_id": {"$lt": "0"}}])
        await self.page("limit=")
        query.limit.assert_called_with(21)
        self.assertIsNone(rows.find.call_args.args[0]["readAtIso"])
        await self.rejected(503, self.page(""))

    def sync(self, body):
        return inbox(self.request(body, "POST"))

    async def test_sync_validates_items_and_counts_only_nonblank_ids(self):
        rows = self.database.userNotifications
        for body in [b"{", b"{} {}", [], 4, {"bucket": 1}, {"workspace": False}, {"limit": "1"},
                     {"loadedTail": []}, {"loadedTail": {"id": True}}, {"knownItems": {}}, {"knownItems": [1]},
                     {"knownItems": [{"id": 1}]}, {"knownItems": [{"revision": "2"}]},
                     {"knownItems": [{"revision": 2**63}]}, {"knownItems": [{"id": "n"}] * 501}]:
            await self.rejected(400, self.sync(body))
        rows.count_documents.assert_not_called()
        rows.find.assert_not_called()
        rows.count_documents = AsyncMock(return_value=0)
        limit = rows.find.return_value.sort.return_value.limit
        limit.return_value.to_list = AsyncMock(return_value=[])
        result = await self.sync({"knownItems": [None, {"id": " "}] + [{"id": "0"}] * 500})
        self.assertEqual(json.loads(result.body)["removedIds"], ["0"])
        limit.assert_called_with(500)
        await self.sync(None)
        limit.assert_called_with(20)

    async def test_sync_preserves_order_removes_moved_and_refreshes_revisions(self):
        rows = self.database.userNotifications
        rows.count_documents = AsyncMock(return_value=3)
        date = "2026-03-01T10:00:00Z"

        def row(uid, revision, group="g"):
            return {"_id": uid, "revision": revision, "payload": {"workspaceGroupId": group}}

        cached = rows.find.return_value
        cached.__aiter__.return_value = [row("later", 3), row("same", 4000000000), row("other", 2, "h"),
                                         {**row("read", 1), "readAtIso": date}, row("edited", 2)]
        limit = cached.sort.return_value.limit
        limit.return_value.to_list = AsyncMock(return_value=[row("new", 1), row("edited", 4)])
        known = [{"id": uid} for uid in [" edited ", "later", "0", "other", "read", "edited", " "]]
        known.append({"id": "same", "revision": 4000000000})
        result = await self.sync({"workspace": "g", "knownItems": known, "loadedTail": {"id": "0", "createdAtIso": date}})
        data = json.loads(result.body)
        self.assertEqual(data["removedIds"], ["0", "other", "read"])
        self.assertEqual([(r["id"], r["revision"]) for r in data["upserts"]], [("edited", 4), ("later", 3), ("new", 1)])
        self.assertEqual(rows.find.call_args_list[0].args[0], {
            "recipientUserId": "owner", "hiddenByBlock": {"$ne": True},
            "_id": {"$in": ["edited", "later", "0", "other", "read", "same"]},
        })
        self.assertEqual(rows.find.call_args.args[0]["$or"], [
            {"createdDate": {"$gt": date}}, {"createdDate": date, "_id": {"$gte": "0"}},
        ])
        limit.assert_called_with(27)
        limit.return_value.to_list.return_value = []
        cached.__aiter__.return_value = [{**row("read", 2, ""), "readAtIso": date}, row("moved", 2)]
        result = await self.sync({"bucket": "all", "workspace": "main", "knownItems": [{"id": "read"}, {"id": "moved"}]})
        data = json.loads(result.body)
        self.assertEqual(data["removedIds"], ["moved"])
        self.assertEqual(data["upserts"][0]["id"], "read")

    async def test_sync_converts_object_id_and_ignores_incomplete_tail(self):
        uid = "507f1f77bcf86cd799439011"
        rows = self.database.userNotifications
        rows.count_documents = AsyncMock(return_value=1)
        rows.find.return_value.sort.return_value.limit.return_value.to_list = AsyncMock(return_value=[{"_id": "legacy"}])
        result = await self.sync({"knownItems": [{"id": uid}], "loadedTail": {"createdAtIso": "date"}})
        self.assertEqual(rows.find.call_args_list[0].args[0]["_id"]["$in"][0].binary.hex(), uid)
        self.assertNotIn("$or", rows.find.call_args.args[0])
        self.assertEqual(json.loads(result.body)["removedIds"], [uid])
        self.assertEqual(json.loads(result.body)["upserts"][0]["revision"], 1)
