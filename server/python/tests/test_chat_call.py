import json
import os
import unittest
from unittest.mock import AsyncMock, MagicMock, patch

from pymongo.errors import PyMongoError
from base.domain.chat.calls import Call, stream, stun
from base.domain.chat.socket import Rooms


class ChatCallTests(unittest.IsolatedAsyncioTestCase):
    async def test_only_targeted_sessions_with_current_access_receive_frames(self):
        ws = MagicMock(headers={}, query_params={})
        ws.send_json, ws.close = AsyncMock(), AsyncMock()
        rows = ws.app.state.real.chats.find.return_value.to_list = AsyncMock()
        call = Call(ws, dict(userId="viewer"), "room")
        frame = dict(kind="roster", participants=["viewer"])
        self.assertIsNone(await call.frame({"frame": frame, "except": call.id}))
        self.assertIsNone(await call.frame(dict(frame=frame, targets={call.id: False})))
        rows.assert_not_awaited()
        rows.return_value = [dict(id="room", ownerUserId="viewer")]
        packet = dict(chatId="room", frame=frame, targets={call.id: True})
        self.assertEqual(await call.frame(packet), dict(frame, selfSessionId=call.id))
        self.assertNotIn("selfSessionId", frame)
        self.assertEqual(await call.frame(dict(frame=dict(kind="signal"))), dict(kind="signal"))

        for failure in (None, PyMongoError("offline")):
            rooms = Rooms()
            rooms.rooms[False, "room"] = {ws: ("viewer", call)}
            rows.return_value, rows.side_effect = [], failure
            redis = MagicMock()
            def batch(*args, **kwargs):
                if redis.xread.await_count > 1:
                    rooms.rooms.clear()
                    return []
                return [(stream.encode(), [(b"1", {b"payload": json.dumps(packet).encode()})])]

            redis.xread = AsyncMock(side_effect=batch)
            await rooms.consume(redis)
            ws.close.assert_awaited_once_with(code=1008)
            ws.close.reset_mock()
            ws.send_json.assert_not_awaited()

    def test_only_complete_matching_binding_responses_are_available(self):
        for failure in ("connect", "short", "type", "length", "transaction", ""):
            with self.subTest(failure=failure), patch("base.domain.chat.calls.socket.socket") as udp:
                sock = udp.return_value.__enter__.return_value
                if failure == "connect":
                    sock.connect.side_effect = OSError("offline")

                def reply(size):
                    request = sock.send.call_args.args[0]
                    self.assertEqual(len(request), 20)
                    self.assertEqual(request[:2], bytes([0, 1]))
                    result = bytearray(request)
                    result[0] = 1
                    if failure == "short":
                        return result[:19]
                    if failure == "type":
                        result[1] = 0
                    if failure == "length":
                        result[3] = 4
                    if failure == "transaction":
                        result[8] ^= 1
                    return result

                sock.recv.side_effect = reply
                self.assertEqual(stun(), not failure)
                udp.return_value.__exit__.assert_called_once()

    async def test_nodes_join_membership_and_disconnection(self):
        ws = MagicMock(headers={}, query_params={})
        ws.app.state.real.chats.find.return_value.to_list = AsyncMock(return_value=[dict(id="room", ownerUserId="v")])
        transition = AsyncMock(return_value=1)
        del ws.app.state.call_transition
        ws.app.state.redis.register_script.return_value = transition
        call = Call(ws, dict(userId="v"), "room")

        async def configure():
            return await call.receive(dict(action="configuration"))

        def payload():
            args = transition.await_args.kwargs
            self.assertEqual(args["keys"], ["call:false:room", stream])
            self.assertEqual(args["args"][3], "v")
            return json.loads(args["args"][-1])

        with patch.dict(os.environ, CHAT_CALL_STUN_URLS="", CHAT_CALL_STUN_PORT="3479"), \
                patch("base.domain.chat.calls.probe", (0, False)), \
                patch("base.domain.chat.calls.stun", return_value=True) as probe:
            for host in (None, "[]", "bad/path"):
                ws.url.hostname = host
                self.assertFalse(await configure())
            probe.assert_not_called()
            ws.url.hostname = "::1"
            self.assertTrue(await configure())
            self.assertEqual(payload()["nodes"][0]["urls"], ["stun:[::1]:3479"])
            ws.url.hostname = "chat.example"
            self.assertTrue(await configure())
            self.assertEqual(payload()["nodes"][0]["urls"], ["stun:chat.example:3479"])
            os.environ["CHAT_CALL_STUN_URLS"] = "stun:first, ,stuns:second"
            self.assertTrue(await configure())
            self.assertEqual(payload()["nodes"][1]["id"], "owned-1")
            self.assertFalse(await call.receive(dict(action="join", nodeId="missing")))
            self.assertTrue(await call.receive(dict(action="join", nodeId="owned-1")))
            probe.assert_called_once()
            await call.close()
            self.assertEqual(payload()["action"], "disconnect")
            end = transition.await_count
            await call.close()
            self.assertFalse(await call.receive(dict(action="signal")))
            self.assertIsNone(await call.frame(dict(frame=dict(kind="signal"))))
            self.assertEqual(transition.await_count, end)
            call = Call(ws, dict(userId="v"), "room")
            self.assertTrue(await call.receive(dict(action="join", nodeId="owned-1")))
            self.assertTrue(await call.receive(dict(action="leave")))
            await call.close()
            self.assertEqual(payload()["action"], "leave")
            call = Call(ws, dict(userId="v"), "room")
            os.environ["CHAT_CALL_STUN_URLS"] = "stun:first,https://invalid"
            self.assertFalse(await configure())
            self.assertFalse(await call.receive(None))
            self.assertFalse(await call.receive(dict(action="disconnect")))
            with patch("base.domain.chat.calls.time.time", return_value=120):
                call.minute, call.count = 2, 512
                self.assertFalse(await call.receive(dict(action="signal")))
                call.minute = -1
                transition.return_value = 0
                self.assertFalse(await call.receive(dict(action="signal")))
                self.assertEqual(call.count, 1)
