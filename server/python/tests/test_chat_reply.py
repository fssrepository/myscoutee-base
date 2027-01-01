import unittest
from datetime import UTC, datetime
from unittest.mock import AsyncMock, MagicMock

from base.domain.accounts.purge import chats

from base.domain.chat.messages import finish_reply, pending_reply


class ChatReplyTests(unittest.IsolatedAsyncioTestCase):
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
        writes = []
        rows.update_one = rows.update_many = AsyncMock(side_effect=lambda *args: writes.append(args))
        await chats(db, "a", datetime.fromtimestamp(0, UTC))
        self.assertEqual(writes[0][1]["$set"]["deletedAtIso"], "1970-01-01T00:00:00.000Z")
        self.assertEqual(writes[1], ({"chatId": "room", "replyTo.id": "original"}, {
            "$set": {"replyTo.sender": "Deleted user", "replyTo.text": "Message unavailable"},
            "$unset": {"replyTo.senderId": "", "replyTo.subjectUserId": ""},
        }))
