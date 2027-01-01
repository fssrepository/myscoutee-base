import json
import unittest
from types import SimpleNamespace
from unittest.mock import AsyncMock, MagicMock

from pymongo.errors import OperationFailure
from starlette.exceptions import HTTPException
from starlette.requests import Request
from base.domain.chat.messages import handle, write
from base.domain.chat.chats import access_snapshot, blocked_page, contact, leave_chat, require, view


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

    async def test_query_errors_precede_room_reads_and_revisions_use_signed_64_bits(self):
        def request(path, query):
            req = self.request(("userId=b&" + query).encode())
            req.scope.update(path="/activities/chats/" + path, path_params={} if path == "page" else {"chat_id": path.split("/")[0]})
            return req

        for handler, path, param in [
            (view, " /header-sync", ""), (view, "page", "pendingOnly=invalid"), (view, "page", "limit=1.5"),
            (view, "room/members/page", "adminServiceOnly=yes"), (blocked_page, "blocked", "pendingOnly=no"),
            (handle, "room/messages", "limit=2147483648"), (view, "room/header-sync", "knownRevision=fail"),
            (view, "room/header-sync", "knownRevision=9223372036854775808"),
            (view, "room/header-sync", "knownRevision=-9223372036854775809"),
        ]:
            with self.assertRaises(HTTPException) as error:
                await handler(request(path, param))
            self.assertEqual(error.exception.status_code, 400, param)
        self.database.chats.find.assert_not_called()
        room = dict(id="room", ownerUserId="b", revision=3, memberIds=["b"])
        self.database.chats.find.return_value.to_list = AsyncMock(return_value=[room])
        for raw in ["", "3", "9223372036854775807", "-9223372036854775808"]:
            response = await view(request("room/header-sync", "knownRevision=" + raw))
            self.assertEqual(json.loads(response.body)["changed"], raw != "3")
        for raw in ["1", "true", "T", "t", "True", "TRUE"]:
            response = await view(request("room/members/page", "pendingOnly=" + raw + "&adminServiceOnly=F"))
            self.assertEqual(json.loads(response.body)["total"], 0)
        self.database.users.find.assert_not_called()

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

    async def test_block_returns_updated_counts_and_leave_reads_latest_owner(self):
        db = self.database
        session = db.client.start_session.return_value.__aenter__.return_value

        async def run(write):
            return await write(session)

        session.with_transaction = AsyncMock(side_effect=run)
        pending = dict(_id="g:a:b", leftUserId="a", rightUserId="b", requestedBy="a", status="pending", groupChatId="g")
        db.users.find.return_value = cursor([self.owner, {"userId": "a"}])
        db.chatAccess.find.side_effect = [cursor([pending]), cursor([])]
        db.chatAccess.update_one = AsyncMock(return_value=SimpleNamespace(matched_count=1))
        db.chats.update_many = AsyncMock()
        db.users.find_one_and_update = AsyncMock(side_effect=[{"contactRequestsPending": 0}, {"blockedUserIds": ["z", "a"]}])
        db.userNotifications.update_many = AsyncMock(return_value=SimpleNamespace(matched_count=0))
        result = await self.put(action="block")
        self.assertEqual(result, {"records": [], "contacts": [], "pendingCount": 0, "blockedCount": 2})
        req = self.request()
        req.scope.update(method="POST", path_params={"id": "g"})
        db.chats.find_one = AsyncMock(return_value=dict(memberIds=["b"], archivedAtIso="2026-01-03T08:00:00Z"))
        db.users.find_one = AsyncMock(return_value={"activities": {"chats": 3}})
        self.assertEqual(json.loads((await leave_chat(req)).body)["chats"], 3)
        db.chats.find_one.assert_awaited_once_with(dict(id="g", ownerUserId="b", channelType="contact"), session=session)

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

    async def test_open_room_and_header_recheck_blocks_but_not_for_groups(self):
        a, b = {"userId": "a", "name": "Alice"}, {"userId": "b"}
        room = dict(id="room", ownerUserId="b", channelType="contact", memberIds=["a", "b"], unread=7)
        self.database.chats.find.return_value.to_list = AsyncMock(return_value=[room])
        users = self.database.users.find
        users.return_value.__aiter__.return_value = [a, b]

        async def read(path):
            req = self.request(b"userId=b")
            req.scope.update(path="/activities/chats/" + path, path_params={"chat_id": "room"})
            return json.loads((await view(req)).body)

        result = await read("by-id/room")
        self.assertEqual(result["unread"], 7)
        self.assertEqual(result["members"][0]["name"], "Alice")
        self.assertEqual(users.call_count, 1)
        for user, target in [(a, "b"), (b, "a")]:
            user["blockedUserIds"] = [" " + target + " "]
            for path in ["by-id/room", "room/header-sync"]:
                with self.assertRaises(HTTPException) as error:
                    await read(path)
                self.assertEqual(error.exception.status_code, 404)
            del user["blockedUserIds"]
        users.side_effect = OperationFailure("read")
        with self.assertRaises(HTTPException) as error:
            await read("room/header-sync")
        self.assertEqual(error.exception.status_code, 503)
        for copy in [dict(room, contactGroup=True), dict(room, memberIds=["b"]), dict(room, channelType="event")]:
            self.database.chats.find.return_value.to_list.return_value = [copy]
            self.assertEqual((await read("room/header-sync"))["unread"], 7)
        users.side_effect = None
        self.assertEqual((await read("by-id/room"))["members"][0]["name"], "Alice")

    async def test_parent_owns_contact_headers_and_grants_but_not_event_rooms(self):
        self.owner.update(userId="child", accountUserId=" b ")
        room = dict(id="room", ownerUserId="b", channelType="contact", unread=7)
        rooms = self.database.chats
        rooms.find.return_value.to_list = AsyncMock(return_value=[room])
        rooms.find_one = AsyncMock(return_value=room)
        users = self.database.users.find_one = AsyncMock(return_value=None)
        req = self.request(b"userId=child")
        req.scope.update(path="/activities/chats/room/header-sync", path_params={"chat_id": "room"})
        with self.assertRaises(HTTPException) as error:
            await view(req)
        self.assertEqual(error.exception.status_code, 401)
        rooms.find_one.assert_awaited_once_with({"ownerUserId": "b", "id": "room", "channelType": "contact"})
        users.assert_awaited_once_with({"userId": "b"})
        users.side_effect = OperationFailure("account")
        with self.assertRaises(HTTPException) as error:
            await view(req)
        self.assertEqual(error.exception.status_code, 503)
        users.side_effect = None
        users.return_value = {"userId": "b"}
        self.assertEqual(json.loads((await view(req)).body)["unread"], 7)
        policies = self.database.accessPolicyDefinitions.aggregate = AsyncMock()
        policies.return_value.to_list.return_value = [dict(permission="chat.message.delete", resourceType="chat", grants=[])]
        self.database.chatMessages.find_one = AsyncMock(return_value=None)
        for subject, status in [(b"child", 404), (b"b", 404), (b"other", 403)]:
            with self.assertRaises(HTTPException) as error:
                await write(self.request(b"userId=" + subject), self.owner, "room", {}, "delete", "missing")
            self.assertEqual(error.exception.status_code, status)
            match = policies.await_args.args[0][2]["$lookup"]["pipeline"][0]["$match"]
            self.assertEqual(match["subjectUserId"], "b")
        room.update(ownerUserId="child", channelType="event", unread=3)
        self.assertEqual(json.loads((await view(req)).body)["unread"], 3)
        self.assertEqual(self.owner["userId"], "child")

    async def test_room_selection_and_archived_history(self):
        rooms = self.database.chats
        other = dict(ownerUserId="a", memberIds=["b"])
        mine = dict(ownerUserId="b")
        rows = rooms.find.return_value.to_list = AsyncMock(return_value=[other, mine])
        rooms.find_one = AsyncMock(return_value=None)

        async def missing(user, history=False, room="room", status=404):
            with self.assertRaises(HTTPException) as error:
                await require(self.database, user, room, history)
            self.assertEqual(error.exception.status_code, status)

        self.assertEqual((await require(self.database, self.owner, " room "))[0], mine)
        rooms.find.assert_called_with({"id": "room", "archivedAtIso": None})
        rows.return_value = [other]
        self.assertEqual((await require(self.database, self.owner, "room"))[0], other)
        support = dict(ownerUserId="a", channelType="appSupport")
        rows.return_value = [support]
        await missing(self.owner)
        await missing(dict(self.owner, admin=True, workspaceGroupId="foreign"))
        self.assertEqual((await require(self.database, dict(self.owner, admin=True), "room"))[0], support)
        for shape in [dict(channelType=" SupportCASE "), dict(supportCase={}), dict(id="c-support-admin-42")]:
            case = dict(shape, ownerUserId="a", memberIds=[" b "], supportBaseGroupId="g")
            rows.return_value = [case]
            self.assertEqual((await require(self.database, self.owner, "room"))[0], case)
            await missing(dict(self.owner, admin=True, workspaceGroupId="other"))
            await missing(dict(self.owner, hostTier="Admin", workspaceGroupId="other"))
            for admin in [dict(userId="admin-demo-ava"), dict(userId="ops", statusText="Admin workspace")]:
                self.assertEqual((await require(self.database, dict(admin, workspaceGroupId="g"), "room"))[0], case)
        rows.return_value = [support]
        await missing(dict(self.owner, hostTier="admin"))
        rows.return_value = []
        await missing(self.owner, room=" ")
        await missing({}, status=401)
        await missing(self.owner, True)
        archive = rooms.find_one.return_value = dict(mine, memberIds=["a", "b"])
        for stamp in ("invalid", "2026-01-03", "2026-01-03T08:00:00", "2026-02-31T08:00:00Z"):
            archive["archivedAtIso"] = stamp
            await missing(self.owner, True)
        archive["archivedAtIso"] = "2026-01-03T08:00:00+02:00"
        await missing(self.owner)
        self.assertEqual(await require(self.database, self.owner, "room", True), (dict(archive, memberIds=[]), []))
        self.assertEqual(archive["memberIds"], ["a", "b"])
        archive["ownerUserId"] = "a"
        await missing(self.owner, True)

    async def open_contact(self, target=" a "):
        req = self.request()
        req.scope.update(method="POST", path="/activities/chats/contact")
        receive = AsyncMock(return_value={"type": "http.request", "body": json.dumps({"targetUserId": target}).encode()})
        return json.loads((await contact(Request(req.scope, receive))).body)

    async def test_contact_reopens_latest_shared_room_and_only_inserts_missing_copies(self):
        self.owner.update(userId="child", accountUserId="b")
        db = self.database
        db.chatAccess.find_one = AsyncMock(return_value={"version": 3})
        people = [dict(userId="a", name="🌍anna Test"), dict(userId="b", name="🌍b")]
        db.users.find.return_value.__aiter__.return_value = people
        mine = dict(id="existing", ownerUserId="b", memberIds=["a", "b"], channelType="contact", unread=2)
        peer = dict(mine, ownerUserId="a")
        saved = dict(mine, id="c-contact-YQpi.3", lastMessage="latest")
        db.chats.find.return_value.to_list = AsyncMock(side_effect=[
            [mine, peer], [dict(mine, unread=7)], [mine, dict(peer, id="other")], [saved], [mine, peer], [mine],
        ])
        db.chats.update_one = AsyncMock()
        self.assertEqual((await self.open_contact())["unread"], 7)
        db.chatAccess.find_one.assert_awaited_once_with({"_id": "1:ab", "status": "approved"}, {"version": 1})
        db.chats.update_one.assert_not_awaited()
        result = await self.open_contact()
        self.assertEqual(result["lastMessage"], "latest")
        calls = db.chats.update_one.await_args_list
        self.assertEqual([c.args[1]["$setOnInsert"]["ownerUserId"] for c in calls], ["a", "b"])
        self.assertEqual([c.args[1]["$setOnInsert"]["avatar"] for c in calls], ["🌍B", "🌍T"])
        for call in calls:
            self.assertTrue(call.kwargs["upsert"])
            self.assertEqual(list(call.args[1]), ["$setOnInsert"])
            self.assertEqual(call.args[1]["$setOnInsert"]["id"], result["id"])
        db.users.find.side_effect = [cursor(people), cursor([dict(people[0], blockedUserIds=["b"]), people[1]])]
        with self.assertRaises(HTTPException) as error:
            await self.open_contact()
        self.assertEqual(error.exception.status_code, 404)

    async def test_contact_permission_guards_and_storage_errors(self):
        async def reject(status, target="a"):
            with self.assertRaises(HTTPException) as error:
                await self.open_contact(target)
            self.assertEqual(error.exception.status_code, status)

        db = self.database
        await reject(400, "b")
        await reject(400, " ")
        self.owner["userId"] = ""
        await reject(401)
        self.owner["userId"] = "b"
        db.chatAccess.find_one = AsyncMock(return_value=None)
        await reject(403)
        db.chatAccess.find_one.return_value = {"version": 3}
        db.users.find.return_value.__aiter__.return_value = []
        await reject(404)
        db.users.find.return_value.__aiter__.return_value = [dict(userId="a"), dict(userId="b", deletedAtIso="old")]
        await reject(404)
        db.users.find.return_value.__aiter__.return_value = [dict(userId="a", initials="A"), dict(userId="b")]
        db.chats.find.return_value.to_list = AsyncMock(return_value=[])
        for operation in (db.chatAccess.find_one, db.users.find, db.chats.find):
            operation.side_effect = OperationFailure("read")
            await reject(503)
            operation.side_effect = None
        for step in (1, 2):
            db.chats.update_one = AsyncMock(side_effect=[None] * (step - 1) + [OperationFailure("write")])
            await reject(503)
            self.assertEqual(db.chats.update_one.await_count, step)


    async def test_message_routes_check_action_and_body_before_access(self):
        async def reject(method, status, action="", payload=b"{", query=b"userId=b"):
            req = self.request(query)
            req.scope.update(method=method, path_params={"chat_id": "room"})
            if action:
                req.path_params.update(action=action, id="m")
            req._receive = AsyncMock(return_value={"type": "http.request", "body": payload})
            with self.assertRaises(HTTPException) as error:
                await handle(req)
            self.assertEqual(error.exception.status_code, status)

        await reject("GET", 400, query=b"")
        await reject("POST", 404, "send")
        for raw in [b"", b"[]", b'{"pinned":"false"}', b'{"pinned":1}', b'{"text":7}', b'{"emoji":false}']:
            await reject("POST", 400, "pin", raw)
        await reject("POST", 400, "edit", b'{"text":" "}')
        await reject("POST", 400, payload=b"{}")
        self.database.chats.find.assert_not_called()
        self.database.chats.find.return_value.to_list = AsyncMock(return_value=[])
        self.database.chats.find_one = AsyncMock(return_value=None)
        await reject("POST", 403, payload=b'{"text":"hello"}')
        for raw in [b'{"pinned":false}', b'{"pinned":true}', b'{"pinned":null}', b"null"]:
            await reject("POST", 403, "pin", raw)
        await reject("POST", 403, "delete")
        await reject("GET", 404)
        self.database.chats.find.side_effect = OperationFailure("read")
        await reject("GET", 503)
        self.database.chatMessages.insert_one.assert_not_called()
