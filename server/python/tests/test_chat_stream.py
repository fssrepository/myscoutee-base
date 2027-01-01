import unittest
from unittest.mock import MagicMock
from base.domain.chat.messages import message_delivery

from base.domain.chat.socket import frame


class ChatStreamTests(unittest.IsolatedAsyncioTestCase):
    def test_only_the_selected_view_is_visible(self):
        hidden = dict(senderHidden=True, text="masked", mine=False)
        shared = dict(senderId="s", senderName="Alex", text="shared")
        event = dict(type="message", chatId="room", **shared)
        self.assertTrue(frame(event, "s")["message"]["mine"])
        event.update(viewerMessages=dict(a=hidden), recipientIds=dict(a=True, b=True, s=True, c=False))
        self.assertEqual(frame(event, "a")["message"], hidden)
        self.assertEqual(frame(event, "b")["message"], dict(shared, mine=False))
        self.assertEqual(frame(event, "s")["message"], dict(shared, mine=True))
        self.assertIsNone(frame(event, "c"))
        self.assertIsNone(frame(event, "other"))

    def test_receipts_and_typing_are_restricted(self):
        event = dict(type="read", chatId="room", senderId="s", senderInitials="S", senderGender="man",
                     senderImageUrl="img", messageIds=["m"], readAtIso="now", unread=1, recipientIds=dict(b=True))
        self.assertIsNone(frame(event, "a"))
        self.assertEqual(frame(event, "b")["read"]["messageIds"], ["m"])
        event.update(type="typing", typing=True, senderName="Alex")
        self.assertTrue(frame(event, "b")["typing"]["typing"])

    async def test_delivery_isolates_both_directions_of_a_block(self):
        db = MagicMock()
        users = [
            dict(userId="s", blockedUserIds=["c", "outside"]), dict(userId="a", blockedUserIds=["s"]),
            dict(userId="b"), dict(userId="c"), dict(userId="other", blockedUserIds=["b"]),
        ]
        db.users.find.return_value.__aiter__.return_value = users
        copies = [dict(ownerUserId=uid, channelType="contact", memberIds=["other"]) for uid in "abc"]
        message = dict(chatId="room", id="m", sender="Alex", senderAvatar=dict(id="s"), text="shared", clientId="private")
        view, event = await message_delivery(db, message, users[1], copies)
        db.users.find.assert_called_once()
        self.assertCountEqual(db.users.find.call_args.args[0]["userId"]["$in"], ["s", "a", "b", "c", "other"])
        self.assertEqual(event["recipientIds"], dict(a=True, b=True, c=True))
        self.assertNotIn("mine", event)
        self.assertCountEqual(event["viewerMessages"], ["a", "c"])
        self.assertTrue(view["senderHidden"])
        self.assertEqual(view["clientId"], "")
        for uid in "ac":
            self.assertEqual(frame(event, uid)["message"], view)
        self.assertEqual(frame(event, "b")["message"]["senderName"], "Alex")
        self.assertIsNone(frame(event, "other"))
        _, event = await message_delivery(db, message, users[2], [])
        self.assertNotIn("viewerMessages", event)
        self.assertNotIn("recipientIds", event)
