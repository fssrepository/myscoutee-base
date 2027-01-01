import unittest

from base.domain.chat.socket import frame


class ChatStreamTests(unittest.TestCase):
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
