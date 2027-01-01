import json
import os
import unittest
from unittest.mock import AsyncMock, MagicMock, patch

from uuid import uuid4

from redis.exceptions import WatchError
from pymongo.errors import PyMongoError
from base.domain.chat.calls import Call, stream, stun
from base.domain.chat.socket import Rooms


CALL = str(uuid4())


def join(**changes):
    return dict(action="join", callId=CALL, nodeId="owned-0", bundle="AQ==", clientId=str(uuid4())) | changes


class RoomStore:
    def __init__(self):
        self.events = []
        self.room = self.conflict = None

    def pipeline(self, *, transaction):
        assert transaction
        return self

    async def __aenter__(self):
        return self

    async def __aexit__(self, *args):
        self.watching = False

    async def watch(self, key):
        assert key == "call:false:room"
        self.watching = True

    async def get(self, key):
        assert self.watching
        return self.room

    async def time(self):
        return 1000, 0

    def multi(self):
        self.pending, self.updated = [], self.room

    def set(self, key, value, *, ex):
        assert key == "call:false:room" and ex == 7200
        self.updated = value

    def delete(self, key):
        assert key == "call:false:room"
        self.updated = None

    def expire(self, key, seconds):
        assert (key, seconds) in [(stream, 45), ("call:false:room", 7200)]

    def xadd(self, key, values, *, minid, approximate):
        assert key == stream and minid == "970000-0" and approximate and values["demo"] == "false"
        self.pending.append(json.loads(values["payload"]))

    async def execute(self):
        if self.conflict:
            self.conflict()
            raise WatchError()
        self.room = self.updated
        self.events.extend(self.pending)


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
                return [(stream.encode(), [(b"1", {b"demo": b"false", b"payload": json.dumps(packet).encode()})])]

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
        store = ws.app.state.redis = RoomStore()
        call = Call(ws, dict(userId="v"), "room")

        async def configure():
            return await call.receive(dict(action="configuration"))

        def payload():
            return store.events[-1]["frame"]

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
            self.assertTrue(await call.receive(join(nodeId="owned-1")))
            probe.assert_called_once()
            await call.close()
            self.assertEqual(payload()["kind"], "ended")
            end = len(store.events)
            await call.close()
            self.assertFalse(await call.receive(dict(action="signal")))
            self.assertIsNone(await call.frame(dict(frame=dict(kind="signal"))))
            self.assertEqual(len(store.events), end)
            call = Call(ws, dict(userId="v"), "room")
            self.assertTrue(await call.receive(join(nodeId="owned-1")))
            self.assertTrue(await call.receive(dict(action="leave", callId=CALL)))
            await call.close()
            self.assertEqual(payload()["kind"], "ended")
            call = Call(ws, dict(userId="v"), "room")
            os.environ["CHAT_CALL_STUN_URLS"] = "stun:first,https://invalid"
            self.assertFalse(await configure())
            self.assertFalse(await call.receive(None))
            self.assertFalse(await call.receive(dict(action="disconnect")))
            with patch("base.domain.chat.calls.time.time", return_value=120):
                call.minute, call.count = 2, 512
                self.assertFalse(await call.receive(dict(action="signal")))
                call.minute = -1
                self.assertFalse(await call.receive(dict(action="signal")))
                self.assertEqual(call.count, 1)

    async def test_native_call_membership_retries_and_epoch(self):
        ws = MagicMock(headers={}, query_params={})
        store = ws.app.state.redis = RoomStore()
        a = Call(ws, dict(userId="a", hostTier="admin"), "room")
        b = Call(ws, dict(userId="b"), "room")
        c = Call(ws, dict(userId="c"), "room")
        first, second = join(), join()
        self.assertTrue(await a.dispatch(first))
        self.assertEqual([p["frame"]["kind"] for p in store.events], ["roster", "invite"])
        self.assertEqual(store.events[1]["except"], a.id)
        self.assertTrue(await a.dispatch(first))
        for caller, request in [(a, join()), (b, first), (b, join(nodeId="owned-1")), (b, join(callId=str(uuid4())))]:
            self.assertFalse(await caller.dispatch(request))
        self.assertTrue(await b.dispatch(dict(action="configuration", nodes=[], available=True)))
        self.assertEqual(store.events[-1]["targets"], {b.id: True})
        self.assertTrue(await b.dispatch(dict(action="decline", callId=CALL)))
        self.assertEqual(store.events[-1]["targets"], {a.id: True})

        def concurrent_join():
            store.room = json.dumps(c.transition(json.loads(store.room), join())[1])
            store.conflict = None

        store.events.clear()
        store.conflict = concurrent_join
        self.assertTrue(await b.dispatch(second))
        self.assertEqual(len(store.events), 1)
        self.assertEqual([p["userId"] for p in store.events[0]["frame"]["participants"]], ["a", "c", "b"])
        mute = dict(action="mute", callId=CALL, targetSessionId=b.id, muted=True)
        for bad in [dict(muted=None), dict(targetSessionId=a.id), dict(targetSessionId="gone")]:
            self.assertFalse(await a.dispatch(mute | bad))
        self.assertFalse(await c.dispatch(mute))
        for muted in (True, False):
            self.assertTrue(await a.dispatch(dict(mute, muted=muted)))
            self.assertIs(store.events[-1]["frame"]["participants"][-1]["mutedByAdmin"], muted)
        commit = dict(action="commit", callId=CALL, data="opaque", epoch=0)
        self.assertFalse(await b.dispatch(commit))
        self.assertFalse(await a.dispatch(dict(commit, epoch=False)))
        self.assertTrue(await a.dispatch(commit))
        self.assertFalse(await a.dispatch(commit))
        self.assertEqual([(x["frame"]["kind"], x["frame"]["epoch"]) for x in store.events[-2:]],
                         [("mls", 1), ("committed", 1)])
        signal = dict(action="signal", callId=CALL, targetSessionId=a.id, data="a" * 49152)
        self.assertTrue(await b.dispatch(signal))
        self.assertEqual(store.events[-1]["except"], b.id)
        self.assertEqual(set(store.events[-1]["targets"]), {a.id, b.id, c.id})
        for bad in [dict(targetSessionId=b.id), dict(targetSessionId="gone"), dict(data=None),
                    dict(data="a" * 49153), dict(action="bad")]:
            self.assertFalse(await b.dispatch(signal | bad))
        self.assertTrue(await b.dispatch(dict(action="disconnect")))
        self.assertFalse(await b.dispatch(signal))
        self.assertTrue(await c.dispatch(dict(action="leave", callId=CALL)))
        self.assertTrue(await a.dispatch(dict(action="disconnect")))
        self.assertIsNone(store.room)
        self.assertEqual(store.events[-1]["frame"]["kind"], "ended")
        self.assertFalse(store.watching)

    async def test_native_call_rejects_bad_identity_full_room_and_conflicts(self):
        ws = MagicMock(headers={}, query_params={})
        store = ws.app.state.redis = RoomStore()
        caller = Call(ws, dict(userId="v"), "room")
        for bad in [dict(video="true"), dict(callId="bad"), dict(clientId=1), dict(bundle=1), dict(bundle="a" * 8193), dict(bundle="!!!")]:
            self.assertFalse(await caller.dispatch(join(**bad)))
        store.conflict = lambda: None
        self.assertFalse(await caller.dispatch(join()))
        self.assertEqual(store.events, [])
        store.conflict = None
        for _ in range(16):
            self.assertTrue(await Call(ws, dict(userId="v"), "room").dispatch(join(video=True)))
        self.assertFalse(await caller.dispatch(join()))
        self.assertEqual(len(json.loads(store.room)["participants"]), 16)
