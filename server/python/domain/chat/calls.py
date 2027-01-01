import asyncio
import json
import os
import re
import socket
import time
from uuid import uuid4

from redis.exceptions import WatchError

from base.common.bootstrap import db, is_demo

from .chats import is_chat_admin, require

stream = "activities:chat:calls"
call_id = re.compile(r"[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}")
probe = (0, False)


def stun():
    request = bytes.fromhex("000100002112a442") + os.urandom(12)
    try:
        with socket.socket(socket.AF_INET, socket.SOCK_DGRAM) as sock:
            sock.settimeout(0.8)
            sock.connect((os.getenv("CHAT_CALL_STUN_HEALTH_HOST") or "stun", 3478))
            sock.send(request)
            result = sock.recv(2048)
            return (
                len(result) >= 20
                and result[:2] == b"\x01\x01"
                and int.from_bytes(result[2:4], "big") <= len(result) - 20
                and result[4:20] == request[4:]
            )
    except OSError:
        return False


def nodes(ws):
    urls = [s.strip() for s in os.getenv("CHAT_CALL_STUN_URLS", "").split(",") if s.strip()]
    default = not urls
    if default:
        host = ws.url.hostname or ""
        if not host or host == "[]":
            return []
        if ":" in host:
            host = f"[{host}]"
        urls = [f"stun:{host}:{os.getenv('CHAT_CALL_STUN_PORT') or '3478'}"]
    if any(not re.fullmatch(r"stuns?:[A-Za-z0-9.\[\]:-]+", s) for s in urls):
        return []
    return [{"id": f"owned-{i}", "label": "MyScoutee" if default else s, "urls": [s]} for i, s in enumerate(urls)]


class Call:
    def __init__(self, ws, user, cid):
        self.id = str(uuid4())
        self.user, self.cid, self.ws = user, cid, ws
        self.minute = self.count = 0
        self.joined = False
        self.closed = False

    def transition(self, room, data):
        action = data.get("action")
        uid = self.user["userId"]
        moderator = is_chat_admin(self.user)
        packets = []

        def send(kind, targets=None, sender=None, exclude=None, payload=None):
            frame = dict(type="call", chatId=self.cid, kind=kind, callId=room["id"], video=room["video"],
                         nodeId=room["node"], epoch=room["epoch"], senderSessionId=sender, data=payload)
            if kind == "roster":
                frame["participants"] = room["participants"]
            packet = dict(chatId=self.cid, frame=frame)
            if targets is not None:
                packet["targets"] = targets
            if exclude:
                packet["except"] = exclude
            packets.append(packet)

        def members():
            return {p["sessionId"]: True for p in room["participants"]}

        if action == "configuration":
            frame = dict(type="call", chatId=self.cid, kind=action, nodes=data["nodes"], available=data["available"])
            packets.append(dict(chatId=self.cid, frame=frame, targets={self.id: True}))
            if room:
                send("invite", {self.id: True})
            return "read", room, packets

        cid = data.get("callId")
        if action != "disconnect" and (not isinstance(cid, str) or not call_id.fullmatch(cid) or room and room["id"] != cid):
            return
        created = not room
        current = room and next((p for p in room["participants"] if p["sessionId"] == self.id), None)
        if action == "join":
            client, bundle, node = data.get("clientId"), data.get("bundle"), data["nodeId"]
            if not isinstance(client, str) or not call_id.fullmatch(client):
                return
            if not isinstance(bundle, str) or len(bundle) > 8192 or not re.fullmatch(r"[a-zA-Z0-9+/]+={0,2}", bundle):
                return
            video = data.get("video")
            if video is not None and not isinstance(video, bool):
                return
            video = video is True
            if created:
                room = dict(id=cid, node=node, video=video, epoch=0, participants=[], muted={})
            if room["node"] != node or not current and len(room["participants"]) >= 16:
                return
            if any(p["clientId"] == client and p is not current for p in room["participants"]):
                return
            member = dict(sessionId=self.id, userId=uid, clientId=client, bundle=bundle, video=video, moderator=moderator)
            if current:
                if any(current[k] != v for k, v in member.items()):
                    return
            else:
                room["participants"].append(member)
        elif room and action == "decline":
            send("declined", members(), self.id)
            return "read", room, packets
        elif not current:
            return
        elif action in ("leave", "disconnect"):
            room["participants"].remove(current)
            if not room["participants"]:
                send("ended")
                return "delete", room, packets
        else:
            target = next((p for p in room["participants"] if p["sessionId"] == data.get("targetSessionId")), None)
            if action == "mute":
                if not moderator or not target or target["userId"] == uid or not isinstance(data.get("muted"), bool):
                    return
                room["muted"][target["userId"]] = data["muted"]
            else:
                payload = data.get("data")
                if not isinstance(payload, str) or len(payload.encode("utf-16-le")) > 2 * 49152:
                    return
                if action == "commit":
                    epoch = data.get("epoch")
                    if current is not room["participants"][0] or type(epoch) is not int or epoch != room["epoch"]:
                        return
                    room["epoch"] += 1
                    send("mls", members(), self.id, self.id, payload)
                    send("committed", {self.id: True})
                    return "save", room, packets
                if action != "signal" or not target or target is current:
                    return
                send("signal", members(), self.id, self.id, payload)
                return "refresh", room, packets
        for p in room["participants"]:
            p["mutedByAdmin"] = room["muted"].get(p["userId"], False)
        send("roster", members())
        if created:
            send("invite", sender=self.id, exclude=self.id)
        return "save", room, packets

    async def dispatch(self, data):
        demo = str(is_demo(self.ws)).lower()
        key = f"call:{demo}:{self.cid}"
        async with self.ws.app.state.redis.pipeline(transaction=True) as tx:
            for _ in range(16):
                try:
                    await tx.watch(key)
                    stored = await tx.get(key)
                    change = self.transition(json.loads(stored) if stored else None, data)
                    if not change:
                        return False
                    operation, room, packets = change
                    now, _ = await tx.time()
                    tx.multi()
                    if operation == "save":
                        tx.set(key, json.dumps(room, allow_nan=False), ex=7200)
                    elif operation == "delete":
                        tx.delete(key)
                    elif operation == "refresh":
                        tx.expire(key, 7200)
                    for packet in packets:
                        tx.xadd(stream, {"payload": json.dumps(packet, allow_nan=False), "demo": demo},
                                minid=f"{(now - 30) * 1000}-0", approximate=True)
                    tx.expire(stream, 45)
                    await tx.execute()
                    return True
                except WatchError:
                    continue
        return False

    async def receive(self, data):
        global probe
        minute = int(time.time()) // 60
        if self.minute != minute:
            self.minute, self.count = minute, 0
        self.count += 1
        if self.closed or self.count > 512 or not isinstance(data, dict) or data.get("action") == "disconnect":
            return False
        await require(db(self.ws), self.user, self.cid)
        action = data.get("action")
        if action in ("configuration", "join"):
            servers = nodes(self.ws)
            if not servers:
                return False
            if time.monotonic() >= probe[0]:
                probe = (time.monotonic() + 5, await asyncio.to_thread(stun))
            if action == "configuration":
                data = {"action": action, "nodes": servers, "available": probe[1]}
            elif not probe[1] or not any(data.get("nodeId") == n["id"] for n in servers):
                return False
        ok = await self.dispatch(data)
        if ok and action in ("join", "leave"):
            self.joined = action == "join"
        return ok

    async def close(self):
        if self.closed:
            return
        self.closed = True
        if self.joined:
            await self.dispatch({"action": "disconnect"})

    async def frame(self, packet):
        targets = packet.get("targets")
        if self.closed or packet.get("except") == self.id or targets is not None and targets.get(self.id) is not True:
            return None
        await require(db(self.ws), self.user, self.cid)
        frame = packet["frame"]
        if frame["kind"] == "roster":
            return {**frame, "selfSessionId": self.id}
        return frame
