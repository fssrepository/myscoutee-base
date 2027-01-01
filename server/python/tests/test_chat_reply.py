import unittest
from types import SimpleNamespace
from starlette.requests import Request
from datetime import UTC, datetime
from unittest.mock import AsyncMock, MagicMock

from base.domain.accounts.purge import chats

from pymongo.errors import OperationFailure
from starlette.exceptions import HTTPException
from base.domain.chat.messages import finish_reply, pending_reply, save_change, write


class ChatReplyTests(unittest.IsolatedAsyncioTestCase):
    async def test_unchanged_edit_checks_owner_without_writing(self):
        owner = dict(userId="v", name="Viewer")
        message = dict(id="m", chatId="room", senderAvatar=dict(id="v"), text="hello", editedAtIso="then")
        database = MagicMock()
        req = Request({
            "type": "http", "method": "POST", "path": "/", "headers": [], "query_string": b"userId=%20v%20",
            "state": {"delegated": owner}, "app": SimpleNamespace(state=SimpleNamespace(real=database)),
        })
        database.chats.find.return_value.to_list = AsyncMock(return_value=[dict(id="room", ownerUserId="v")])
        policies = database.accessPolicyDefinitions.aggregate = AsyncMock()
        policies.return_value.to_list.return_value = [dict(permission="chat.message.edit", resourceType="chat", grants=[])]
        database.users.find.return_value.__aiter__.return_value = [owner]
        find = database.chatMessages.find_one = AsyncMock(return_value=message)
        async def edit(action="edit", key=" m ", text=" hello "):
            return await write(req, owner, " room ", dict(text=text), action, key)
        for action, key, text, status in [("unknown", "m", "", 404), ("edit", " ", "hello", 400), ("edit", "m", " ", 400)]:
            with self.assertRaises(HTTPException) as error:
                await edit(action, key, text)
            self.assertEqual(error.exception.status_code, status)
        find.assert_not_awaited()
        result = await edit()
        self.assertEqual((result["text"], result["editedAtIso"]), ("hello", "then"))
        self.assertNotIn("previousText", message)
        find.assert_awaited_once_with(dict(chatId="room", id="m"))
        self.assertEqual(policies.await_args.args[0][2]["$lookup"]["pipeline"][0]["$match"]["resourceId"], "room")
        for row, status in [(None, 404), (dict(message, senderAvatar=None), 403),
                            (dict(message, senderAvatar=dict(id="other")), 403), (dict(message, deletedAtIso="now"), 400)]:
            find.return_value = row
            with self.assertRaises(HTTPException) as error:
                await edit()
            self.assertEqual(error.exception.status_code, status)
        database.chatMessages.update_one.assert_not_called()
        database.chats.update_many.assert_not_called()

    async def test_changes_require_original_room_version_and_quote(self):
        identity = {"_id": "key", "chatId": "room"}
        blank = {"$in": [None, ""]}
        for extra, expected in [
            (dict(editedAtIso="", replyTo=None), dict(editedAtIso=blank, deletedAtIso=blank)),
            (dict(editedAtIso="then", deletedAtIso="now", replyTo=dict(text=" quote ")),
             {"editedAtIso": "then", "deletedAtIso": "now", "replyTo.text": " quote "}),
        ]:
            message = dict(identity, **extra, text="old")
            rows = MagicMock()
            rows.update_one = AsyncMock(side_effect=[MagicMock(matched_count=0), OperationFailure("write"), MagicMock(matched_count=1)])
            for status in (409, 503):
                with self.assertRaises(HTTPException) as result:
                    await save_change(SimpleNamespace(chatMessages=rows), message, dict(text="updated"))
                self.assertEqual(result.exception.status_code, status)
                self.assertEqual(message["text"], "old")
            await save_change(SimpleNamespace(chatMessages=rows), message, dict(text="updated"))
            rows.update_one.assert_awaited_with(dict(identity, **expected), {"$set": dict(text="updated")})
            self.assertEqual(message["text"], "updated")

    async def test_only_copy_quotes_after_checking_the_same_room_source(self):
        value = dict(id=" original ", sender="forged", text=" excerpt ", senderId="bad", subjectUserId="bad")
        message = dict(_id="key", chatId="room", replyTo=pending_reply(value))
        self.assertIsNone(pending_reply(None))
        self.assertIsNone(pending_reply(dict(id=" ")))
        self.assertEqual(message["replyTo"], dict(id="original", sender="", text=""))
        regular = dict(sender="Alex", senderAvatar=dict(id="a"), text="full")
        notice = dict(subjectUserId="b", text="joined.")
        unavailable = dict(id="original", sender="Deleted user", text="Message unavailable")
        for source, expected in [
            (regular, dict(id="original", sender="Alex", senderId="a", text="excerpt")),
            (notice, dict(id="original", sender="System", **notice)),
            (None, unavailable),
            (dict(regular, deletedAtIso="now"), unavailable),
        ]:
            for matched in [0, 1]:
                rows = AsyncMock()
                rows.find_one.return_value = source
                rows.update_one.return_value.matched_count = matched
                actual = await finish_reply(rows, message, value)
                self.assertEqual(actual, expected if matched else unavailable)
                self.assertEqual(rows.find_one.await_args.args[0], dict(chatId="room", id="original"))
                self.assertEqual(rows.find_one.await_args.args[1]["subjectUserId"], 1)
                rows.update_one.assert_awaited_once_with(
                    {"_id": "key", "replyTo.id": "original", "replyTo.sender": "", "replyTo.text": ""},
                    {"$set": {"replyTo": expected}},
                )

    async def test_purge_hides_source_before_removing_identity_and_text_from_quotes(self):
        db = MagicMock()
        rows = db.chatMessages
        source, polls = MagicMock(), MagicMock()
        source.__aiter__.return_value = [dict(_id="key", chatId="room", id="original")]
        rows.find.side_effect = [source, polls]
        db.chats.update_many = AsyncMock()
        db.chats.distinct = AsyncMock(return_value=[" room ", "", None])
        rows.distinct = AsyncMock(return_value=["room", "empty"])
        rows.find_one = AsyncMock(side_effect=[dict(id="m", text="next", senderAvatar=dict(id=" p "), sentAtIso="later"), None])
        writes = []
        rows.update_one = rows.update_many = AsyncMock(side_effect=lambda *args: writes.append(args))
        await chats(None, " ", datetime.fromtimestamp(0, UTC))
        await chats(db, " a ", datetime.fromtimestamp(0, UTC))
        self.assertEqual(writes[0][1]["$set"]["previousText"], [])
        self.assertEqual(writes[0][1]["$set"]["messageAttachmentKeys"], [])
        self.assertEqual(rows.find_one.await_count, 2)
        self.assertEqual(db.chats.update_many.await_count, 5)
        for i, cid in enumerate(["room", "empty"]):
            self.assertEqual(rows.find_one.await_args_list[i].args, ({"chatId": cid},))
            self.assertEqual(rows.find_one.await_args_list[i].kwargs["sort"], [("sentAtIso", -1), ("id", -1)])
            fields = dict(lastMessageId="m", lastMessage="next", lastSenderId="p", lastSubjectUserId=None) if not i else dict(
                lastMessageId="", lastMessage="", lastSenderId="", lastSubjectUserId=None,
            )
            self.assertEqual(db.chats.update_many.await_args_list[1 + 2*i].args, (
                {"id": cid, "archivedAtIso": None}, {"$set": fields},
            ))
            self.assertEqual(db.chats.update_many.await_args_list[2 + 2*i].args, (
                {"id": cid, "archivedAtIso": {"$ne": None}, "$or": [{"lastSenderId": "a"}, {"lastSubjectUserId": "a"}]},
                {"$set": {"lastMessage": "Message unavailable", "lastSenderId": ""}, "$unset": {"lastSubjectUserId": ""}},
            ))
        self.assertEqual(writes[0][1]["$set"]["deletedAtIso"], "1970-01-01T00:00:00.000Z")
        self.assertEqual(writes[1], ({"chatId": "room", "replyTo.id": "original"}, {
            "$set": {"replyTo.sender": "Deleted user", "replyTo.text": "Message unavailable"},
            "$unset": {"replyTo.senderId": "", "replyTo.subjectUserId": ""},
        }))
        quote = writes[1]
        writes.clear()
        rows.update_one = AsyncMock(return_value=MagicMock(matched_count=1))
        db.chats.update_many.reset_mock()
        await save_change(db, dict(_id="key", chatId="room", id="original"), dict(deletedAtIso="now"))
        self.assertEqual(rows.update_one.await_args.args[1]["$set"], dict(
            deletedAtIso="now", readBy=[], messageReadByUserIds=[], reactions=[], messageReactionUserIds=[],
        ))
        self.assertEqual(writes, [quote])
        db.chats.update_many.assert_awaited_once_with(
            {"id": "room", "archivedAtIso": {"$ne": None}, "lastMessageId": "original"},
            {"$set": {"lastMessage": "Message unavailable", "lastSenderId": ""}, "$unset": {"lastSubjectUserId": ""}},
        )
