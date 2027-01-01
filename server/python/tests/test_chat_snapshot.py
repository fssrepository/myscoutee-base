import json
import unittest
from types import SimpleNamespace
from unittest.mock import AsyncMock, MagicMock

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

    async def put(self, target="a", **command):
        req = self.request()
        req.scope.update(method="PUT", path_params={"user_id": target})
        receive = AsyncMock(return_value={"type": "http.request", "body": json.dumps(command).encode()})
        req = Request(req.scope, receive)
        return json.loads((await access_snapshot(req)).body)

    async def test_only_still_visible_room_after_commit(self):
        db = self.database
        session = db.client.start_session.return_value.__aenter__.return_value

        async def run(write):
            return await write(session)

        session.with_transaction = AsyncMock(side_effect=run)
        pending = dict(_id="pair", leftUserId="a", rightUserId="b", requestedBy="b", status="pending", version=3)
        db.chatAccess.find_one = AsyncMock(return_value=pending)
        users = [{"userId": "a"}, {"userId": "other"}]
        db.users.find.side_effect = lambda *a, **kw: cursor([self.owner, {"userId": "a"}] if "session" in kw else users)
        for change in (dict(requestedBy="a"), dict(status="rejected"), dict(leftUserId="other"),
                       dict(eventId="e"), dict(groupChatId="other"), dict(status="archived")):
            db.chatAccess.find.return_value = cursor([dict(pending, **change)])
            self.assertNotIn("chat", await self.put(action="request"))
        db.chatAccess.find.side_effect = lambda query: cursor([pending])
        users[0]["blockedUserIds"] = ["b"]
        self.assertNotIn("chat", await self.put(action="request"))
        self.assertFalse(db.chats.mock_calls)
        del users[0]["blockedUserIds"]
        room = dict(id="c-contact-YQpi.4", ownerUserId="b", memberIds=["a", "b"])
        db.chats.find_one = AsyncMock(return_value=room)
        self.assertEqual((await self.put(action="request"))["chat"]["id"], room["id"])
        db.chats.find_one.assert_awaited_once_with(dict(id=room["id"], ownerUserId="b", archivedAtIso=None))
        db.chats.find_one.side_effect = OperationFailure("room")
        with self.assertRaises(HTTPException) as error:
            await self.put(action="request")
        self.assertEqual(error.exception.status_code, 503)
        db.chats.find_one.side_effect = None
        pending.update(status="approved", requestedBy="a")
        db.chats.find.return_value.to_list = AsyncMock(return_value=[room])
        self.assertNotIn("chat", await self.put(action="approve"))
        db.chats.find.return_value.to_list.return_value.append(dict(room, ownerUserId="a"))
        self.assertEqual((await self.put(action="approve"))["chat"]["id"], room["id"])
        pending.update(groupChatId="g")
        db.chats.find_one.return_value = dict(room, id="g")
        self.assertEqual((await self.put(action="approve", groupChatId="g"))["chat"]["id"], "g")
        db.chatAccess.find_one.return_value = dict(pending, status="rejected")
        self.assertNotIn("chat", await self.put(action="reject", groupChatId="g"))

    async def test_bad_target_or_command_does_not_start_a_transaction(self):
        for target, command, status in (
            (" ", {}, 404), ("b", {}, 404), ("a", {"action": True}, 400), ("a", {"message": []}, 400),
            ("a", {"groupChatId": {}}, 400), ("a", {"version": True}, 400),
        ):
            with self.assertRaises(HTTPException) as error:
                await self.put(target, **command)
            self.assertEqual(error.exception.status_code, status)
        self.database.client.start_session.assert_not_called()
