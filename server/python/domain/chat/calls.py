import asyncio
import json
import os
import re
import socket
import time
from pathlib import Path
from uuid import uuid4

from base.common.bootstrap import db, is_demo, text

from .chats import require

stream = "activities:chat:calls"
script = (Path(__file__).resolve().parents[3] / "resources/chat/call.lua").read_text()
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

    async def dispatch(self, data):
        u = self.user
        demo = str(is_demo(self.ws)).lower()
        admin = (
            text(u, "hostTier").lower() == "admin"
            or text(u, "statusText").lower() == "admin workspace"
            or u["userId"] in ("admin-demo-ava", "admin-demo-noel")
        )
        redis = self.ws.app.state.redis
        if not hasattr(self.ws.app.state, "call_transition"):
            self.ws.app.state.call_transition = redis.register_script(script)
        return bool(
            await self.ws.app.state.call_transition(
                keys=["call:" + demo + ":" + self.cid, stream],
                args=[demo, self.cid, self.id, u["userId"], str(admin).lower(), json.dumps(data, allow_nan=False)],
            )
        )

    async def receive(self, data):
        global probe
        minute = int(time.time()) // 60
        if self.minute != minute:
            self.minute, self.count = minute, 0
        self.count += 1
        if self.count > 512 or not isinstance(data, dict) or data.get("action") == "disconnect":
            return False
        await require(db(self.ws), self.user, self.cid)
        action = data.get("action")
        if action in ("configuration", "join"):
            if time.monotonic() >= probe[0]:
                probe = (time.monotonic() + 5, await asyncio.to_thread(stun))
            servers = nodes(self.ws)
            if not servers:
                return False
            if action == "configuration":
                data = {"action": action, "nodes": servers, "available": probe[1]}
            elif not probe[1] or not any(data.get("nodeId") == n["id"] for n in servers):
                return False
        ok = await self.dispatch(data)
        if ok and action in ("join", "leave"):
            self.joined = action == "join"
        return ok

    async def close(self):
        if self.joined:
            await self.dispatch({"action": "disconnect"})

    def frame(self, packet):
        if packet.get("except") == self.id or "targets" in packet and self.id not in packet["targets"]:
            return None
        frame = packet["frame"]
        if frame["kind"] == "roster":
            return {**frame, "selfSessionId": self.id}
        return frame
