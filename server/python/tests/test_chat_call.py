import json
import unittest
from unittest.mock import AsyncMock, MagicMock

from pymongo.errors import PyMongoError
from base.domain.chat.calls import Call, stream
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
