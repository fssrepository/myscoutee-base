import json
import unittest
from types import SimpleNamespace
from unittest.mock import MagicMock

from pymongo.errors import OperationFailure
from starlette.exceptions import HTTPException
from starlette.requests import Request
from base.domain.chat.chats import access_snapshot, blocked_page


async def cursor(rows):
    for row in rows:
        yield row


class ChatSnapshotTests(unittest.IsolatedAsyncioTestCase):
    def setUp(self):
        self.database = MagicMock()
        self.owner = {"userId": "b", "contactRequestsPending": 1, "blockedUserIds": [" z ", None, ""]}

    def request(self, query=b""):
        return Request({
            "type": "http", "method": "GET", "path": "/navigator/chat-access", "query_string": query,
            "headers": [], "state": {"delegated": self.owner},
            "app": SimpleNamespace(state=SimpleNamespace(real=self.database)),
        })

    async def test_visibility_and_contact_cards(self):
        event = {"leftUserId": "a", "rightUserId": "b", "requestedBy": "a", "status": "pending", "eventId": "e"}
        self.database.chatAccess.find.return_value = cursor([
            dict(event, _id="expired", expiresAtIso="2000-01-01T00:00:00Z"),
            dict(event, _id="malformed", expiresAtIso="not a date"),
            dict(event, _id="closed", status="approved"),
            dict(event, _id="outgoing", leftUserId="b", rightUserId="a"),
            dict(event, _id="archived", status="archived"),
            {"_id": "group", "leftUserId": "b", "rightUserId": "a", "status": "approved",
             "groupChatId": "g", "message": "Hello", "version": 3, "requestedAtIso": "2026-01-01", "decidedAtIso": "2026-01-02"},
            dict(event, _id="active", requestedAtIso="2026-02-01", expiresAtIso="2999-01-01T00:00:00Z"),
            *(dict(event, _id=uid, leftUserId=uid) for uid in ["missing", "deleted", "old", "z", "blocked", "foreign"]),
        ])
        self.database.users.find.return_value = cursor([
            {"userId": "a", "gender": " woman ", "images": [{"private": True}]},
            {"userId": "deleted", "profileStatus": "DELETED"}, {"userId": "old", "deletedAtIso": "yesterday"},
            {"userId": "z"}, {"userId": "blocked", "blockedUserIds": [" b "]}, {"userId": "foreign", "workspaceGroupId": "other"},
        ])
        result = json.loads((await access_snapshot(self.request())).body)
        self.database.chatAccess.find.assert_called_once_with({"$or": [{"leftUserId": "b"}, {"rightUserId": "b"}]})
        records = result.pop("records")
        self.assertEqual(result, {"contacts": [], "pendingCount": 1, "blockedCount": 1})
        self.assertEqual([r["id"] for r in records], ["active", "group"])
        self.assertEqual(records[0]["eventId"], "e")
        self.assertEqual(records[0]["contact"], {
            "id": "a", "userId": "a", "name": "Contact", "initials": "", "city": "", "avatarUrl": "",
            "gender": "woman", "headline": "", "methods": [], "createdAtIso": "2026-02-01", "updatedAtIso": "2026-02-01",
        })
        self.assertEqual(records[1]["contact"]["updatedAtIso"], "2026-01-02")
        self.assertEqual(records[1]["groupChatId"], "g")
        self.assertEqual(records[1]["message"], "Hello")

    async def test_blocked_page_order_missing_profiles_and_cursor(self):
        self.owner["blockedUserIds"] = ["missing", " a ", "b"]
        self.database.users.find.return_value = cursor([
            {"userId": "a", "name": " A ", "initials": "A", "city": "Paris", "images": ["first", "second"]},
        ])
        self.assertEqual(json.loads((await blocked_page(self.request(b"limit=2"))).body), {
            "items": [{"id": "missing"}, {"id": "a", "name": "A", "initials": "A", "city": "Paris", "avatarUrl": "first"}],
            "total": 3, "nextCursor": "2",
        })
        self.assertCountEqual(self.database.users.find.call_args.args[0]["userId"]["$in"], ["missing", "a"])
        self.assertEqual(json.loads((await blocked_page(self.request(b"cursor=3"))).body), {"items": [], "total": 3, "nextCursor": None})
        self.database.users.find.assert_called_once()

    async def test_anonymous_and_database_errors(self):
        async def reject(handler, status):
            with self.assertRaises(HTTPException) as error:
                await handler(self.request())
            self.assertEqual(error.exception.status_code, status)

        for uid in ("", "anonymousUser"):
            self.owner["userId"] = uid
            await reject(access_snapshot, 401)
        self.database.chatAccess.find.assert_not_called()
        self.owner["userId"] = "b"
        self.database.chatAccess.find.side_effect = OperationFailure("records")
        await reject(access_snapshot, 503)
        self.database.chatAccess.find.side_effect = None
        self.database.chatAccess.find.return_value = cursor([{"leftUserId": "a", "rightUserId": "b"}])
        self.database.users.find.side_effect = OperationFailure("profiles")
        await reject(access_snapshot, 503)
        await reject(blocked_page, 503)
