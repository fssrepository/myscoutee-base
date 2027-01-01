import unittest
from unittest.mock import patch

from starlette.exceptions import HTTPException
from base.domain.chat.access import decision, ordered_pair


@patch("base.domain.chat.access.now", return_value="now")
class ChatAccessTests(unittest.TestCase):
    def test_pair_keys_use_utf16_length_and_order_in_both_directions(self, clock):
        for a, b, key in [
            ("sender", "viewer", "6:senderviewer"), ("a", "bc", "1:abc"), ("ab", "c", "2:abc"),
            ("Éva", "Őrs", "3:ÉvaŐrs"), ("😀", "\ue000", "2:😀\ue000"), ("a😀", "b", "3:a😀b"),
        ]:
            for pair in ([a, b], [b, a]):
                self.assertEqual(ordered_pair(pair), ([a, b], key))

    def test_request_boundaries_and_retries(self, clock):
        expected = {"requestedBy": "me", "status": "pending", "requestedAtIso": "now"}
        for message in ["á" * 160, "🌍" * 80]:
            command = {"action": " request ", "message": f" {message} "}
            self.assertEqual(decision(None, "me", command, ""), dict(expected, message=message))
            with self.assertRaises(HTTPException) as error:
                decision(None, "me", dict(command, message=message + "a"), "")
            self.assertEqual(error.exception.status_code, 400)
        for status in ("rejected", "archived"):
            self.assertEqual(decision({"status": status}, "me", {"action": "request"}, ""), expected)
        for status in ("pending", "approved"):
            self.assertIsNone(decision({"status": status}, "me", {"action": "request"}, ""))

    def test_decisions_preserve_request_and_check_version(self, clock):
        pending = {"requestedBy": "peer", "version": 3, "message": "Hello", "status": "pending", "requestedAtIso": "earlier"}
        for action, status in [("approve", "approved"), ("reject", "rejected")]:
            row = dict(pending, groupChatId="room")
            command = {"action": action, "version": 3}
            result = decision(row, "me", command, "room")
            self.assertEqual(result, dict(row, status=status, decidedAtIso="now"))
            self.assertEqual(row["status"], "pending")
            self.assertIsNone(decision(result, "me", command, "room"))
        event = dict(pending, eventId="event")
        for code, row, action, version, group in [
            (400, event, "request", 3, "room"), (409, event, "approve", 3, ""),
            (400, None, "invalid", 3, ""), (403, None, "approve", 3, ""),
            (403, dict(pending, requestedBy="me"), "reject", 3, ""),
            (403, pending, "approve", 3, "room"), (409, dict(pending, status="archived"), "approve", 3, ""),
            (409, dict(pending, version=None), "approve", 3, ""),
            (409, pending, "approve", None, ""), (409, pending, "approve", 2, ""),
        ]:
            with self.subTest(row=row, action=action, version=version), self.assertRaises(HTTPException) as error:
                decision(row, "me", {"action": action, "version": version}, group)
            self.assertEqual(error.exception.status_code, code)
