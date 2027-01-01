import json
import unittest
from types import SimpleNamespace
from unittest.mock import AsyncMock, MagicMock

from pymongo.errors import OperationFailure
from starlette.exceptions import HTTPException
from starlette.requests import Request

from base.domain.chat.messages import message_preview, messages
from base.domain.chat.chats import bounds, chat, chat_initials, listing, page, read_cursor, view


class ChatPageTests(unittest.IsolatedAsyncioTestCase):
    def test_chat_initials_prefer_saved_values_and_use_whole_unicode_characters(self):
        self.assertEqual(chat_initials({"initials": "ID"}, ""), "ID")
        for name, expected in [("", "CH"), (" \t ", "CH"), ("ő", "Ő"), ("🌍b", "🌍B"), ("  Éva M  Nagy ", "ÉN")]:
            self.assertEqual(chat_initials({}, name), expected)

    def test_support_case_only_exposes_normalized_public_fields(self):
        def project(row):
            return chat(row, {}, {"userId": "me"})["supportCase"]

        self.assertIsNone(project({"id": "plain"}))
        for row in ({"id": "c-support-admin-42"}, {"channelType": " SUPPORTCASE "},
                    {"supportCase": {"status": "other", "assignee": {"userId": "  "}}}):
            self.assertEqual(project(row), {"status": "pending", "assignee": None, "updatedAtIso": ""})
        for status in ("Warned", "Picked", "Solved", "Blocked"):
            record = {"status": f" {status} ", "internal": "private", "updatedAtIso": " now ",
                      "assignee": {"userId": " a ", "name": " Ada ", "initials": " A ", "internal": "private"}}
            self.assertEqual(project({"supportCase": record}), {
                "status": status.lower(), "updatedAtIso": "now",
                "assignee": {"userId": "a", "name": "Ada", "initials": "A"},
            })

    def test_normal_message_clears_the_previous_notice_subject(self):
        preview = message_preview(dict(text="joined", subjectUserId="b", sentAtIso="then"))
        self.assertEqual(preview["lastSubjectUserId"], "b")
        preview.update(message_preview(dict(id="m", text=" hello ", senderAvatar=dict(id="a"), sentAtIso="now")))
        self.assertEqual(preview, dict(lastMessageId="m", lastMessage="hello", lastSenderId="a", lastSubjectUserId=None, dateIso="now"))

    def test_attachment_and_deleted_previews(self):
        for kind, title, expected in [
            (" IMAGE ", " ", "Sent an image"),
            ("event", " ", "Shared an event"),
            ("asset", " ", "Shared an asset"),
            ("voice", " ", "Sent a voice clip"),
            ("poll", " ", "Created a poll"),
            ("link", " ", "Shared a link"),
            ("doc", " Notes ", "Notes"),
            ("file", " ", "Shared an attachment"),
        ]:
            row = dict(sentAtIso="now", text=" ", attachments=[dict(type=kind, title=title), dict(type="poll")])
            self.assertEqual(message_preview(row)["lastMessage"], expected)
            self.assertEqual(message_preview(dict(row, text=" hi "))["lastMessage"], "hi")
        self.assertEqual(message_preview(dict(sentAtIso="now"))["lastMessage"], "")
        deleted = message_preview(dict(sentAtIso="then", deletedAtIso="now", subjectUserId="b", text="secret"))
        self.assertEqual(deleted["lastMessage"], "Deleted a message")
        self.assertIsNone(deleted["lastSubjectUserId"])

    def setUp(self):
        self.owner = {"userId": "me", "activities": {"chats": 7}}
        self.database = MagicMock()
        self.rows = self.database.chats
        self.window = self.rows.find.return_value
        self.window.sort.return_value = self.window.skip.return_value = self.window.limit.return_value = self.window
        self.window.to_list = AsyncMock(return_value=[{"id": "a", "title": " Ada "}])
        self.rows.count_documents = AsyncMock(return_value=3_000_000_000)
        self.match = {"ownerUserId": "me", "archivedAtIso": None}

    async def test_notice_text_and_quotes_match_preview_without_internal_ids(self):
        self.database.users.find.return_value.__aiter__.return_value = [dict(userId="a", name=" Alex ", images=["photo"], blockedUserIds=["me"]), dict(userId="c")]
        self.database.userNotifications.count_documents = AsyncMock(return_value=0)
        rows = self.database.chatMessages
        window = rows.find.return_value
        window.sort.return_value = window.skip.return_value = window.limit.return_value = window
        notice = dict(id="m", subjectUserId="a", text="joined.", sender="System")
        quote = dict(id="t", senderId="a", sender="Alex", text="Hello")
        message = dict(id="s", sender="Alex", senderAvatar=dict(id="a", initials="A"), clientId="private", text="hello",
                       readBy=[dict(id=" a "), dict(id=" c ")], reactions=[
                           dict(userId=" a "), dict(userId="c", userName=" Chris ", userGender=" Female ", emoji=" ok ", private=True),
                           dict(userId="gone", userName="Old", userInitials="O", emoji="hi", reactedAtIso=" then "),
                       ],
                       attachments=[
                           dict(ownerUserId=" a ", url="private"),
                           dict(ownerUserId="c", title=" Photo ", lifecycleRevision=7, internal=True, status=" unavailable ", sizeBytes=123),
                           dict(ownerUserId="c", type="link"),
                       ], pinnedByUserId="a")
        window.to_list = AsyncMock(return_value=[
            notice, dict(id="n", replyTo=notice), dict(id="p", replyTo=quote),
            dict(notice, id="q", deletedAtIso="now", replyTo=notice), dict(id="r", replyTo=dict(quote, senderId="c")),
            message, dict(message, id="v", senderAvatar=dict(id="c")),
            dict(id="d", sender="Old", senderAvatar=dict(id="gone", initials="O"), deletedAtIso="now", deletedByUserId="a", deletedByName="Alex"),
        ])
        rows.count_documents = AsyncMock(return_value=8)
        for members, visible in [(["a", "me"], True), (["me"], False), (["a"], False)]:
            room = dict(id="room", ownerUserId="me", memberIds=members, channelType="event")
            self.rows.find.return_value.to_list = AsyncMock(return_value=[room])
            items = (await messages(None, self.owner, "room", {}, False, self.database))["items"]
            expected = "Alex joined." if visible else "A member joined."
            self.assertEqual(items[0]["text"], expected)
            self.assertEqual(items[1]["replyTo"], dict(id="m", sender="System", text=expected))
            self.assertEqual(items[2]["replyTo"], dict(id="t", sender="Alex" if visible else "", text="Hello"))
            self.assertEqual(items[3]["text"], "")
            self.assertIsNone(items[3]["replyTo"])
            self.assertEqual(items[4]["replyTo"]["sender"], "Alex")
            blocked = items[5]
            self.assertEqual(blocked["text"], "hello")
            self.assertEqual(blocked["senderId"], "")
            self.assertEqual(blocked["clientId"], "")
            self.assertIs(blocked.get("senderHidden"), None if visible else True)
            self.assertEqual(blocked["senderName"], "Alex" if visible else "")
            self.assertEqual(blocked["senderImageUrl"], "photo" if visible else "")
            self.assertEqual(blocked["pinnedByUserId"], "")
            self.assertEqual([reader["id"] for reader in blocked["readBy"]], ["c"])
            self.assertEqual(blocked["reactions"], [
                dict(userId="c", userName="Chris", userGender="woman", userInitials="", emoji="ok", reactedAtIso=""),
                dict(userId="gone", userName="Deleted user", userGender="deleted", userInitials="DU", emoji="hi", reactedAtIso="then"),
            ])
            self.assertEqual(blocked["attachments"], [])
            photo, link = items[6]["attachments"]
            self.assertEqual((photo["ownerUserId"], photo["title"], photo["sizeBytes"]), ("c", "Photo", 123))
            self.assertEqual(photo["status"], "unavailable")
            self.assertNotIn("lifecycleRevision", photo)
            self.assertNotIn("internal", photo)
            self.assertEqual(link["status"], "available")
            self.assertIsNone(link["sizeBytes"])
            self.assertEqual(items[6]["senderId"], "c")
            self.assertEqual(items[7]["senderName"], "Deleted user")
            self.assertEqual(items[7]["senderInitials"], "DU")
            self.assertEqual(items[7]["senderImageUrl"], "")
            self.assertEqual(items[7]["deletedByName"], "")
            self.assertEqual(items[7]["deletedByUserId"], "")
            self.assertNotIn("subjectUserId", json.dumps(items))
            self.assertCountEqual(self.database.users.find.call_args.args[0]["userId"]["$in"], ["a", "c", "gone"])

    async def test_target_seeks_by_time_and_id_in_resolved_room(self):
        self.window.to_list.return_value = [dict(id="room", ownerUserId="me")]
        sent = "2026-01-03T08:00:00Z"
        def item(key):
            return dict(id=key, sentAtIso=sent, senderAvatar=dict(id="peer"))
        self.database.users.find.return_value.__aiter__.return_value = [dict(userId="peer")]
        self.database.userNotifications.count_documents = AsyncMock(return_value=2)
        rows = self.database.chatMessages
        rows.find_one = AsyncMock(side_effect=[item("m"), item("z"), item("m"), item("m"), None, item("m"), None])
        rows.count_documents = AsyncMock(side_effect=[14001, 14005, 14006, 14001, 1])
        window = rows.find.return_value
        window.sort.return_value = window.skip.return_value = window.limit.return_value = window
        window.to_list = AsyncMock(return_value=[item("m"), item("b"), item("a")])
        async def read(cursor):
            q = dict(targetMessageId=" m ", cursor=cursor, limit="2")
            return await messages(None, self.owner, " room ", q, False, self.database)
        result = await read("  ")
        self.assertEqual(result["total"], 14005)
        self.assertEqual(result["notificationUnread"], 2)
        self.assertEqual([x["id"] for x in result["items"]], ["m", "b"])
        self.assertEqual(json.loads(result["nextCursor"]), dict(id="b", at=sent))
        target, boundary = rows.find_one.await_args_list
        self.assertEqual(target.args[0], dict(chatId="room", id="m"))
        self.assertEqual(boundary.args[1], {"_id": 0, "id": 1, "sentAtIso": 1})
        self.assertEqual(boundary.kwargs, dict(skip=1, sort=[("sentAtIso", 1), ("id", 1)]))
        self.assertEqual(boundary.args[0]["$or"][1], dict(sentAtIso=sent, id={"$gt": "m"}))
        self.assertEqual(rows.find.call_args.args[0]["$and"][1]["$or"][1]["id"], {"$lt": "z"})
        window.to_list.return_value = [item("a")]
        self.assertIsNone((await read(result["nextCursor"]))["nextCursor"])
        self.assertEqual(rows.find.call_args.args[0]["$and"][1]["$or"][1]["id"], {"$lt": "b"})
        self.assertEqual((await read(""))["total"], 1)
        self.assertEqual((await read(""))["total"], 1)
        with self.assertRaises(HTTPException) as missing:
            await read("")
        self.assertEqual(missing.exception.status_code, 404)

    async def test_archived_history_retains_nanos_and_never_marks_read(self):
        sent, first, last = "2026-01-03T08:00:00Z", "2026-01-03T08:00:01.100000001Z", "2026-01-03T08:00:01.100000002Z"
        archive = dict(id="room", ownerUserId="me")
        self.rows.find_one = AsyncMock(return_value=archive)
        self.rows.find.return_value.to_list = AsyncMock(return_value=[])
        self.database.users.find.return_value.__aiter__.return_value = [self.owner]
        inbox = self.database.userNotifications.count_documents = AsyncMock(return_value=2)
        rows = self.database.chatMessages
        window = rows.find.return_value
        window.sort.return_value = window.skip.return_value = window.limit.return_value = window
        rows.count_documents = AsyncMock(return_value=2)
        item = dict(id="m", sentAtIso=sent, senderAvatar={"id": "me"}, text="last", editedAtIso=last,
                    previousText=[dict(text="original"), dict(text="first", editedAtIso=first), dict(text="invalid", editedAtIso="bad"),
                                  dict(text="invalid", editedAtIso=1), None])
        for cutoff, expected in [(sent, "original"), ("2026-01-03T10:00:01.1+02:00", "original"), (first, "first"), (last, "last")]:
            archive["archivedAtIso"] = cutoff
            window.to_list = AsyncMock(return_value=[item.copy()])
            page = await messages(None, self.owner, "room", {"limit": "1", "cursor": '{"id":"ignored"}'}, True, self.database)
            rows.find.assert_called_with({"chatId": "room", "sentAtIso": {"$lte": cutoff}}, None)
            self.assertEqual(page["items"][0]["text"], expected)
            self.assertTrue(page["items"][0]["mine"])
            self.assertIsNone(page["read"])
            self.assertEqual(json.loads(page["nextCursor"]), {"id": "m", "at": sent})
            self.assertEqual(inbox.await_args.args[0]["recipientUserId"], "me")
        window.to_list = AsyncMock(return_value=[dict(item, editedAtIso="bad", previousText=[], sentAtIso=""), item])
        page = await messages(None, self.owner, "room", {"cursor": page["nextCursor"], "limit": "1"}, True, self.database)
        rows.find.assert_called_with({"$and": [
            {"chatId": "room", "sentAtIso": {"$lte": last}},
            {"$or": [{"sentAtIso": {"$lt": sent}}, {"sentAtIso": sent, "id": {"$lt": "m"}}]},
        ]}, None)
        self.assertEqual(page["items"][0]["text"], "Message unavailable")
        self.assertEqual(json.loads(page["nextCursor"]), {"id": "m"})
        self.assertIsNone(page["read"])
        req = Request({"type": "http", "headers": [], "query_string": b"", "app": SimpleNamespace(state=SimpleNamespace(real=self.database))})
        self.rows.find.return_value.to_list.return_value = [{"id": "room", "ownerUserId": "me"}]
        window.to_list.return_value = [item]
        own = await messages(req, self.owner, "room", {"cursor": json.dumps({"id": "prev", "at": last})}, True)
        self.assertIsNone(own["read"])
        self.assertTrue(own["items"][0]["mine"])
        rows.update_many.assert_not_called()

    async def test_combined_contexts_include_owner_dates_and_stable_order(self):
        result = await listing(self.database, self.owner, {
            "contextFilter": " contacts,appSupport,unknown ", "cursor": " 2 ", "limit": "110",
            "sort": " Relevance ", "sortDirection": "ASC", "rangeStartIso": " 2026-03-01 ", "rangeEndIso": "2026-04-01",
        })
        self.assertEqual((result["chats"], result["total"], result["nextCursor"]), (7, 3, None))
        self.assertEqual(result["items"][0]["title"], "Ada")
        self.rows.find.assert_called_once_with({
            **self.match, "channelType": {"$in": ["contact", "appSupport", "supportCase"]},
            "dateIso": {"$gte": "2026-03-01", "$lte": "2026-04-01"},
        }, None)
        self.window.skip.assert_called_once_with(2)
        self.window.limit.assert_called_once_with(100)
        self.window.sort.assert_called_once_with([("unread", 1), ("dateIso", -1), ("id", 1)])
        await listing(self.database, self.owner, {"contextFilter": "contacts"})
        self.rows.find.assert_called_with({**self.match, "channelType": "contact"}, None)
        await listing(self.database, self.owner, {"contextFilter": "service"})
        self.rows.find.assert_called_with({**self.match, "channelType": {"$in": ["appSupport", "supportCase"]}}, None)
        await listing(self.database, self.owner, {"contextFilter": "service", "limit": "1", "cursor": "5", "sort": "relevance"}, True)
        self.rows.find.assert_called_with(self.match, None)
        self.window.sort.assert_called_with([("dateIso", -1), ("id", 1)])
        self.window.skip.assert_called_with(0)
        self.window.limit.assert_called_with(100)
        self.rows.count_documents.assert_not_called()

    def test_bounds_and_invalid_cursor_values(self):
        for raw in ("-2", "2147483648", "1_2", "1.2", "", "garbage"):
            self.assertEqual(bounds({"cursor": raw, "limit": "-1"}), (0, 10))
        self.assertEqual(bounds({"cursor": " +002 ", "limit": "3"}), (2, 3))
        self.assertEqual(page([{}], 7, 3_000_000_000), {"items": [{}], "total": 2147483647, "nextCursor": "8"})
        self.assertEqual(read_cursor('{"id":"0","at":null,"unread":null}')["id"], "0")
        for raw in ("{", "{}", '{"id":1}', '{"id":"a","at":1}', '{"id":"a"}{}',
                    '{"id":"a","unread":1.0}', '{"id":"a","unread":1e0}',
                    '{"id":"a","unread":2147483648}', '{"id":"a","unread":true}'):
            self.assertEqual(read_cursor(raw), {})

    async def test_missing_date_only_uses_numeric_cursor_on_first_page(self):
        anchor = '{"id":"a","at":"when","unread":2}'
        for cursor in ("", anchor):
            for item in ({"id": "a", "dateIso": "when", "unread": 2}, {"id": "a"}):
                self.window.to_list.return_value = [item, {"id": "b"}] if cursor else [item]
                result = await listing(self.database, self.owner, {"cursor": cursor, "limit": "1"})
                self.assertEqual(result["total"], 2147483647)
                self.assertEqual(len(result["items"]), 1)
                self.assertEqual(result["nextCursor"], anchor if "dateIso" in item else None if cursor else "1")
                self.window.limit.assert_called_with(2 if cursor else 1)

    async def test_continuations_respect_ties_and_missing_unread_values(self):
        for direction, op in (("asc", "$gt"), ("desc", "$lt")):
            for unread in (None, 2):
                cursor = json.dumps({"id": "a", "at": "d", "unread": unread})
                q = {"cursor": cursor, "sortDirection": direction}
                result = await listing(self.database, self.owner, {**q, "secondaryFilter": "relevant"})
                self.assertIsNone(result["nextCursor"])
                choices = [{"unread": unread, "dateIso": {"$lt": "d"}}, {"unread": unread, "dateIso": "d", "id": {"$gt": "a"}}]
                if unread is not None:
                    choices.append({"unread": {op: unread}})
                    if direction == "desc":
                        choices.append({"unread": None})
                elif direction == "asc":
                    choices.append({"unread": {"$ne": None}})
                self.rows.find.assert_called_with({"$and": [self.match, {"$or": choices}]}, None)
                self.rows.count_documents.assert_awaited_with(self.match)
                await listing(self.database, self.owner, q)
                self.assertEqual(self.rows.find.call_args.args[0]["$and"][1]["$or"][0], {"dateIso": {op: "d"}})

    async def read(self, path, query=b"userId=me"):
        req = Request({
            "type": "http", "method": "GET", "path": "/activities/chats" + path, "query_string": query,
            "headers": [], "state": {"delegated": self.owner}, "path_params": {"chat_id": "r"} if "/r" in path else {},
            "app": SimpleNamespace(state=SimpleNamespace(real=self.database)),
        })
        return json.loads((await view(req)).body)

    async def test_member_cursor_preserves_filters_and_skips_empty_and_pending_pages(self):
        path = "/r/members/page"
        self.owner["blockedUserIds"] = [" z "]
        room = {"id": "r", "ownerUserId": "me", "memberIds": [" me ", "b", "b", "", "c", "z"]}
        self.window.to_list.return_value = [room]
        users = self.database.users
        users.count_documents = AsyncMock(return_value=3)
        window = users.find.return_value
        window.sort.return_value = window.skip.return_value = window.limit.return_value = window
        window.to_list = AsyncMock(return_value=[
            {"userId": "b", "name": " 🌍 Bob Jones ", "gender": " WOMAN ", "images": [None, " ", " image "]}, {"userId": "c"},
        ])
        result = await self.read(path, b'userId=me&limit=1&cursor={"id":"a"}')
        self.assertEqual(result, {"total": 3, "nextCursor": '{"id":"b"}', "items": [
            {"id": "b", "name": "🌍 Bob Jones", "gender": "woman", "initials": "🌍B", "imageUrl": "image", "status": "accepted"},
        ]})
        match = {"userId": {"$in": ["me", "b", "c", "z"], "$nin": ["z"]}, "blockedUserIds": {"$ne": "me"}}
        users.count_documents.assert_awaited_once_with(match)
        self.assertEqual(users.find.call_args.args[0], {"$and": [match, {"userId": {"$gt": "a"}}]})
        window.limit.assert_called_once_with(2)
        window.to_list.return_value = [{"userId": "c"}, {"userId": "d", "initials": "DD"}]
        last = await self.read(path)
        self.assertEqual([u["initials"] for u in last["items"]], ["C", "DD"])
        self.assertIsNone(last["nextCursor"])
        users.find.side_effect = OperationFailure("offline")
        with self.assertRaises(HTTPException) as error:
            await self.read(path)
        self.assertEqual(error.exception.status_code, 503)
        self.assertEqual((await self.read(path, b"userId=me&pendingOnly=true"))["total"], 0)
        del room["memberIds"]
        self.assertEqual((await self.read(path))["total"], 0)

    async def test_room_read_failures_return_unavailable(self):
        self.rows.find.side_effect = OperationFailure("offline")
        for path in ("", "/page", "/by-id/r", "/r/members/page", "/r/header-sync"):
            for query, status in ((b"userId=me", 503), (b"", 400)):
                with self.assertRaises(HTTPException) as error:
                    await self.read(path, query)
                self.assertEqual(error.exception.status_code, status)

    async def test_support_selects_workspace_and_viewer_copy_before_status_and_date(self):
        admin = dict(self.owner, workspaceGroupId="team", hostTier=" Admin ")
        q = {"contextFilter": "service", "adminServiceOnly": "TRUE", "limit": "1"}
        reverse = {"rangeStartIso": "2026-04-02", "rangeEndIso": "2026-04-01T10:00"}
        for query in (reverse, {**q, **reverse}):
            empty = await listing(self.database, self.owner, query)
            self.assertEqual((empty["total"], empty["chats"], empty["nextCursor"]), (0, 7, None))
        self.assertEqual((await listing(self.database, {}, {}))["total"], 0)
        with self.assertRaises(HTTPException) as error:
            await listing(self.database, self.owner, q)
        self.assertEqual(error.exception.status_code, 403)
        self.rows.find.assert_not_called()
        self.rows.aggregate.assert_not_called()
        self.rows.aggregate = AsyncMock()
        self.rows.aggregate.return_value.__anext__.side_effect = [
            {"metadata": [{"total": 5}], "items": [{"id": "case"}]}, StopAsyncIteration(), {"metadata": [], "items": []},
        ]
        result = await listing(self.database, admin, {
            **q, "rangeStartIso": "2026-03-01", "rangeEndIso": "2026-04-01T01:00:00.123456+01:00",
            "secondaryFilter": "relevant", "sortDirection": "ASC", "supportCaseFilter": " Solved ",
        })
        self.assertEqual((result["total"], result["nextCursor"], result["items"][0]["id"]), (5, "1", "case"))
        stages = self.rows.aggregate.call_args.args[0]
        self.assertEqual(stages[0]["$match"]["supportBaseGroupId"], "team")
        self.assertEqual(stages[3]["$group"]["_id"], "$id")
        self.assertEqual(stages[5]["$match"], {"supportCase.status": "solved",
            "dateIso": {"$gte": "2026-03-01T00:00:00Z", "$lte": "2026-04-01T00:00:00.123Z"}})
        self.assertEqual(stages[6]["$facet"]["items"], [
            {"$sort": {"unread": 1, "dateIso": -1, "id": 1}}, {"$skip": 0}, {"$limit": 1}])
        empty = await listing(self.database, {"userId": "admin-demo-ava"}, {
            **q, "rangeStartIso": "2026-02-30", "rangeEndIso": "invalid"})
        self.assertEqual(empty["total"], 0)
        self.assertEqual(len(self.rows.aggregate.call_args.args[0]), 6)
        result = await listing(self.database, {"userId": "a", "statusText": "ADMIN WORKSPACE"}, {
            **q, "rangeStartIso": "1970-01-01T00:00:00Z", "rangeEndIso": "1970-01-01"})
        self.assertEqual(result["total"], 0)
        self.assertEqual(self.rows.aggregate.call_args.args[0][5]["$match"], {"dateIso": {"$gte": "1970-01-01T00:00:00Z"}})

    async def test_member_notice_previews_follow_visibility_and_membership(self):
        room = dict(id="r", ownerUserId="me", channelType="event", lastMessage="joined.", lastSubjectUserId="a")
        users = self.database.users.find
        self.window.to_list.return_value = [room]
        for members, profile, name in [
            (["a", "me"], {"blockedUserIds": ["me"]}, "Alex"), (["me"], {"blockedUserIds": ["me"]}, "A member"),
            (["a"], {"blockedUserIds": ["me"]}, "A member"), (["me"], {}, "Alex"),
            (["a", "me"], {"status": "d"}, "A member"), (["me"], {"profileStatus": "DELETED"}, "A member"),
            (["me"], None, "A member"),
        ]:
            room["memberIds"] = members
            users.return_value.__aiter__.return_value = [] if profile is None else [dict(profile, userId="a", name=" Alex ")]
            for path in ("/page", "/by-id/r", "/r/header-sync"):
                result = await self.read(path)
                item = result["items"][0] if path == "/page" else result
                self.assertEqual(item["lastMessage"], name + " joined.")
                self.assertNotIn("lastSubjectUserId", item)
                self.assertIn("a", users.call_args.args[0]["userId"]["$in"])
        users.side_effect = OperationFailure("subject")
        with self.assertRaises(HTTPException) as error:
            await self.read("/r/header-sync")
        self.assertEqual(error.exception.status_code, 503)

    async def test_blocks_hide_group_labels_members_and_header_senders(self):
        room = dict(id="r", ownerUserId="me", memberIds=["me", "bob", "c"], channelType="contact", contactGroup=True,
                    title="Bob", avatar="B", lastSenderId="bob", invitedByUserId="bob", lastMessage="hello")
        bob = {"userId": "bob"}
        self.window.to_list.return_value = [room]
        users = self.database.users
        users.find.return_value.__aiter__.return_value = [self.owner, bob, {"userId": "c"}]
        users.find_one = AsyncMock(return_value=None)
        for incoming in (False, True):
            self.owner["blockedUserIds"] = [] if incoming else [" bob "]
            bob["blockedUserIds"] = ["me"] if incoming else []
            item = (await self.read("/page"))["items"][0]
            self.assertEqual(item["memberIds"], ["me", "c"])
            self.assertEqual([u["id"] for u in item["members"]], item["memberIds"])
            self.assertEqual([item[k] for k in ("title", "avatar", "lastSenderId", "lastMessage")], ["", "", "", "hello"])
            self.assertNotIn("invitedByUserId", item)
            self.assertEqual(await self.read("/by-id/r"), item)
            header = await self.read("/r/header-sync")
            self.assertIsNone(header["lastSenderId"])
            self.assertEqual(header["lastMessage"], "hello")
            if incoming:
                users.find_one.assert_awaited_once_with({"userId": "bob", "blockedUserIds": {"$ne": "me"}}, {"_id": 1})
            else:
                users.find_one.assert_not_called()
        room.update(channelType="event", invitedByUserId="c")
        event = (await self.read(""))[0]
        self.assertEqual((event["title"], event["invitedByUserId"]), ("Bob", "c"))
        room.update(ownerUserId="c", invitedByUserId="bob")
        bob["blockedUserIds"] = []
        self.assertNotIn("invitedByUserId", await self.read("/by-id/r"))
        with self.assertRaises(HTTPException) as error:
            await self.read("/r/header-sync")
        self.assertEqual(error.exception.status_code, 404)
        room.update(ownerUserId="me")
        users.find_one.return_value = {"_id": 1}
        for sender in ("me", "bob"):
            room["lastSenderId"] = sender
            self.assertEqual((await self.read("/r/header-sync"))["lastSenderId"], sender)
        users.find_one.side_effect = OperationFailure("offline")
        with self.assertRaises(HTTPException) as error:
            await self.read("/r/header-sync")
        self.assertEqual(error.exception.status_code, 503)

    async def test_integration_room_uses_the_same_visible_profiles(self):
        from unittest.mock import patch
        from base.domain.integrations.clients import api

        self.owner.update(admin=False, blockedUserIds=["bob"])
        room = dict(ownerUserId="me", memberIds=["bob", "me", "c"], channelType="event", lastSenderId="bob")
        self.window.to_list.return_value = [room]
        self.database.users.find.return_value.__aiter__.return_value = [self.owner, {"userId": "bob"}]
        req = Request({"type": "http", "method": "GET", "path": "/integrations/v1/chats/r", "query_string": b"",
                       "path_params": {"id": "r"}, "headers": []})
        with patch("base.domain.integrations.clients.access", return_value=(self.database, self.owner, "read", None)):
            item = json.loads((await api(req)).body)
        self.assertEqual(item["memberIds"], ["me", "c"])
        self.assertEqual(item["lastSenderId"], "")
