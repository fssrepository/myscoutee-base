import asyncio
import json
import unittest
from unittest.mock import AsyncMock, MagicMock, patch

from pymongo.errors import PyMongoError
from base.domain.chat.socket import Rooms, connect, stream
from base.domain.notifications.chat import offline


class ChatSocketTests(unittest.IsolatedAsyncioTestCase):
    def setUp(self):
        user = dict(userId="viewer")
        ws = self.ws = MagicMock(headers={}, query_params=dict(chatId=" room "), scope={"state": {"delegated": user}, "query_string": b"chatId=%20room%20"})
        ws.state.delegated = user
        ws.close, ws.accept, ws.send_json, ws.receive = AsyncMock(), AsyncMock(), AsyncMock(), AsyncMock()
        self.db = ws.app.state.real
        self.db.chats.find.return_value.to_list = AsyncMock(return_value=[dict(id="room", ownerUserId="viewer")])
        self.redis = ws.app.state.redis
        self.redis.time = AsyncMock(return_value=(1000, 0))
        self.redis.zrem = AsyncMock()
        self.tx = self.redis.pipeline.return_value
        self.tx.execute = AsyncMock()
        async def idle(*args, **kwargs):
            await asyncio.Event().wait()

        self.redis.xread = AsyncMock(side_effect=idle)
        catalog = MagicMock()
        catalog.load = AsyncMock(return_value={"data": {"chat.send.failed": "failed", "chat.call.error.signaling": "call failed"}})
        ws.app.state.catalogs = {self.db: catalog}
        self.rooms = Rooms()

    async def test_handshake_rejects_bad_origin_missing_or_inaccessible_room_and_outage(self):
        ws = self.ws
        ws.headers = dict(origin="https://other.invalid")
        await connect(ws)
        ws.headers = {}
        for query in (b"", b"chatId=%20&chatId=other", b"chatId=%zz", b"chatId=room&bad=%", b"chatId=x;y"):
            ws.scope["query_string"] = query
            await connect(ws)
        self.db.chats.find.assert_not_called()
        ws.scope["query_string"] = b"chatId=event%3Aone+two&chatId=other"
        self.db.chats.find.return_value.to_list.side_effect = [[], PyMongoError("read")]
        await connect(ws)
        await connect(ws)
        self.db.chats.find.assert_called_with({"id": "event:one+two", "archivedAtIso": None})
        self.assertEqual(ws.close.await_count, 8)
        ws.close.assert_awaited_with(code=1008)
        ws.accept.assert_not_awaited()
        self.redis.time.assert_not_awaited()
        self.redis.zrem.assert_not_awaited()

    async def test_offline_uses_live_demo_sockets_and_preserves_colons_in_ids(self):
        self.ws.headers["x-app-session-kind"] = "demo"
        self.tx.execute.return_value = (1, [b"user:b:" + b"a" * 36, b"user:b:" + b"b" * 36])
        self.assertEqual(await offline(self.ws, "room", ["a", "user:b", "c"]), ["a", "c"])
        key = "activities:chat:presence:demo:room"
        self.tx.zremrangebyscore.assert_called_once_with(key, "-inf", 1000)
        self.tx.zrange.assert_called_once_with(key, 0, -1)

    async def test_frames_retain_their_own_ids_and_cleanup_presence_on_disconnect(self):
        ws = self.ws
        self.db.users.find.return_value.__aiter__.return_value = [ws.state.delegated]
        policy = self.db.accessPolicyDefinitions.aggregate = AsyncMock()
        policy.return_value.to_list.return_value = [dict(permission="chat.message", resourceType="chat", grants=[])]
        self.db.chatMessages.find_one = AsyncMock(return_value=dict(
            id="m", clientId="stored", chatId="room", text="hello", senderAvatar=dict(id="viewer")))
        frames = [
            json.dumps(dict(type="edit", messageId=" m ", clientId=" c ")), "{", "[]", "{}",
            json.dumps(dict(type="call")), json.dumps(dict(type="edit", messageId="m", text="hello")),
        ]
        ws.receive.side_effect = [*(dict(type="websocket.receive", text=text) for text in frames),
                                  dict(type="websocket.disconnect")]
        await self.rooms.listen(ws)
        ws.accept.assert_awaited_once()
        sent = [call.args[0] for call in ws.send_json.await_args_list]
        self.assertEqual([frame["type"] for frame in sent], ["error", "error", "error", "call", "ack"])
        self.assertEqual([frame["error"] for frame in sent], ["failed", "failed", "failed", "call failed", None])
        self.assertEqual((sent[0]["messageId"], sent[0]["clientId"]), ("m", "c"))
        self.assertIsNone(sent[1]["messageId"])
        self.assertIsNone(sent[2]["clientId"])
        self.assertEqual((sent[-1]["messageId"], sent[-1]["clientId"]), ("m", "stored"))
        key = "activities:chat:presence:real:room"
        self.redis.pipeline.assert_called_once_with(transaction=True)
        self.tx.zremrangebyscore.assert_called_once_with(key, "-inf", 1000)
        member, = self.tx.zadd.call_args.args[1]
        self.assertTrue(member.startswith("viewer:"))
        self.tx.zadd.assert_called_once_with(key, {member: 1090})
        self.tx.expire.assert_called_once_with(key, 100)
        self.tx.execute.assert_awaited_once()
        self.redis.zrem.assert_awaited_once_with(key, member)
        self.assertEqual(self.rooms.rooms, {})
        self.assertIsNone(self.rooms.reader)

    async def test_binary_and_oversized_utf8_frames_close_before_dispatch(self):
        for packet, expected in [(dict(bytes=b"{}"), 1003), (dict(text="á" * 32769), 1009)]:
            self.ws.receive.return_value = dict(type="websocket.receive", **packet)
            await self.rooms.listen(self.ws)
            self.ws.close.assert_awaited_with(code=expected)
            self.assertFalse(self.rooms.rooms)
            self.ws.send_json.assert_not_awaited()

    async def test_stream_retries_and_isolates_sessions_and_failed_clients(self):
        rooms, redis = self.rooms, self.redis
        other = MagicMock(send_json=AsyncMock(side_effect=OSError("closed")))
        rooms.rooms[False, "room"] = {other: ("viewer", None), self.ws: ("viewer", None)}
        event = dict(chatId="room", type="message", senderId="viewer", text="visible")

        def batch(cursors, **kwargs):
            count = redis.xread.await_count
            if count == 1:
                raise OSError("offline")
            if count == 2:
                return [(stream.encode(), [(b"1", {b"payload": json.dumps(event).encode()})])]
            if count == 3:
                return [(stream.encode(), [
                    (b"2", {b"payload": json.dumps(event).encode(), b"demo": b"true"}),
                    (b"3", {b"payload": json.dumps(event).encode(), b"demo": b"unknown"}),
                    (b"4", {b"payload": json.dumps(dict(event, recipientIds={})).encode(), b"demo": b"false"}),
                    (b"5", {b"payload": b"null", b"demo": b"false"}),
                    (b"6", {b"payload": b'{"chatId":["room"]}', b"demo": b"false"}),
                    (b"7", {b"demo": b"false"}),
                    (b"8", {b"payload": b"{", b"demo": b"false"}),
                    (b"9", {b"payload": json.dumps(event).encode(), b"demo": b"false"}),
                ])]
            rooms.rooms.clear()
            return []

        redis.xread.side_effect = batch
        with patch("base.domain.chat.socket.asyncio.sleep", new_callable=AsyncMock) as delay:
            await rooms.consume(redis)
        delay.assert_awaited_once_with(1)
        self.assertEqual(redis.xread.await_args.args[0][stream], b"9")
        other.send_json.assert_awaited_once()
        self.ws.send_json.assert_awaited_once()
        self.assertTrue(self.ws.send_json.await_args.args[0]["message"]["mine"])
