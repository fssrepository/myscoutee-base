import asyncio
import json
import os
import re
import time
from contextlib import suppress
from urllib.parse import parse_qs
from uuid import uuid4

from base.common.bootstrap import db, is_demo, prod, text
from base.domain.accounts.session import identify
from base.domain.localization.bundle import message
from base.domain.notifications.chat import presence, refresh
from pymongo.errors import PyMongoError
from starlette.exceptions import HTTPException
from starlette.routing import Route, WebSocketRoute
from starlette.websockets import WebSocketDisconnect

from .calls import Call
from .calls import stream as calls
from .access import profile_strings
from .chats import chat_initials, resolve_room
from .messages import mark, message_gender, publish, stream, write

origins = set(
    re.split(
        "[,; ]+",
        os.getenv("WEBSOCKET_ALLOWED_ORIGIN_PATTERNS")
        or (
            "https://localhost,https://127.0.0.1,http://localhost:8080,http://127.0.0.1:8080"
            if prod
            else "http://localhost,http://localhost:4200,https://localhost,https://localhost:4200"
        ),
    )
)


def socket_frame(kind, cid):
    return dict(type=kind, chatId=cid, read=None, typing=None, message=None, messageId=None, clientId=None, error=None)


def frame(event, uid):
    allowed = event.get("recipientIds")
    if allowed is not None and allowed.get(uid) is not True:
        return None
    kind = event["type"]
    result = socket_frame(kind, event["chatId"])
    if kind in ("read", "typing"):
        data = {
            "userId": event["senderId"],
            "userInitials": event["senderInitials"],
            "userGender": event["senderGender"],
        }
        if kind == "read":
            data.update(
                userImageUrl=event["senderImageUrl"],
                messageIds=event["messageIds"],
                readAtIso=event["readAtIso"],
                unread=event["unread"],
            )
        else:
            data.update(userName=event["senderName"], typing=event["typing"])
        result[kind] = data
    elif uid in (event.get("viewerMessages") or {}):
        result["message"] = event["viewerMessages"][uid]
    else:
        internal = {"type", "chatId", "typing", "messageIds", "readAtIso", "unread", "viewerMessages", "recipientIds"}
        result["message"] = {k: v for k, v in event.items() if k not in internal}
        result["message"]["mine"] = uid == event.get("senderId")
    return result


class Rooms:
    def __init__(self):
        self.rooms = {}
        self.reader = None

    async def consume(self, redis):
        cursors = {stream: str(int(time.time() * 1000)) + "-0", calls: str(int(time.time() * 1000)) + "-0"}
        while self.rooms:
            try:
                for name, entries in await redis.xread(cursors, block=10000, count=100):
                    for cursor, fields in entries:
                        cursors[name.decode()] = cursor
                        mode = fields.get(b"demo")
                        if mode not in (b"true", b"false"):
                            continue
                        try:
                            event = json.loads(fields[b"payload"])
                        except (ValueError, KeyError):
                            continue
                        if not isinstance(event, dict) or not isinstance(event.get("chatId"), str):
                            continue
                        clients = self.rooms.get((mode == b"true", event["chatId"]), {})
                        await asyncio.gather(*(
                            self._deliver(clients, ws, uid, call, name, event)
                            for ws, (uid, call) in list(clients.items())
                        ))
            except Exception:
                await asyncio.sleep(1)

    @staticmethod
    async def _deliver(clients, ws, uid, call, name, event):
        try:
            out = await call.frame(event) if name == calls.encode() else frame(event, uid)
            if out:
                await asyncio.wait_for(ws.send_json(out), timeout=2)
            return
        except (HTTPException, PyMongoError):
            code = 1008
        except (OSError, RuntimeError, TimeoutError, WebSocketDisconnect):
            code = 1011
        clients.pop(ws, None)
        with suppress(OSError, RuntimeError, TimeoutError, WebSocketDisconnect):
            await asyncio.wait_for(ws.close(code=code), timeout=2)

    async def listen(self, ws):
        try:
            cid, profile, user = await authorize_socket(ws)
        except (HTTPException, PyMongoError):
            return await ws.close(code=1008)
        key = is_demo(ws), cid
        call = Call(ws, user, cid)
        self.rooms.setdefault(key, {})[ws] = (user["userId"], call)
        if self.reader is None or self.reader.done():
            self.reader = asyncio.create_task(self.consume(ws.app.state.redis))
        socket_id = str(uuid4())
        task = asyncio.create_task(refresh(ws, cid, user["userId"], socket_id))
        try:
            await presence(ws, cid, user["userId"], socket_id, "join")
            await ws.accept()
            while True:
                packet = await ws.receive()
                if packet["type"] == "websocket.disconnect":
                    break
                raw = packet.get("text")
                if raw is None:
                    await ws.close(code=1003)
                    return
                if len(raw.encode()) > 65536:
                    await ws.close(code=1009)
                    return
                data = {}
                try:
                    data = json.loads(raw)
                    if not isinstance(data, dict):
                        raise ValueError()
                    if text(data, "type").lower() == "call":
                        if not await call.receive(data.get("call")):
                            await ws.send_json(
                                {
                                    "type": "call",
                                    "kind": "error",
                                    "chatId": cid,
                                    "error": await message(ws, "chat.call.error.signaling"),
                                }
                            )
                    else:
                        ack = await receive(ws, profile, cid, data)
                        if ack:
                            await ws.send_json(ack)
                except (ValueError, HTTPException, PyMongoError):
                    error = socket_frame("error", cid)
                    if isinstance(data, dict):
                        error.update(messageId=text(data, "messageId") or None, clientId=text(data, "clientId") or None)
                    error["error"] = await message(ws, "chat.send.failed")
                    await ws.send_json(error)
        finally:
            task.cancel()
            await asyncio.gather(task, return_exceptions=True)
            with suppress(Exception):
                await presence(ws, cid, user["userId"], socket_id, "leave")
            with suppress(Exception):
                await call.close()
            clients = self.rooms[key]
            clients.pop(ws, None)
            if not clients:
                del self.rooms[key]
            if not self.rooms:
                task, self.reader = self.reader, None
                task.cancel()
                with suppress(asyncio.CancelledError):
                    await task


async def receive(ws, user, cid, data):
    action = text(data, "type").lower()
    if action in ("typing", "read"):
        chat, copies, _, user = await resolve_room(db(ws), user, cid)
        if action == "typing":
            name = text(user, "name") or user["userId"]
            await publish(
                ws,
                {
                    "type": "typing",
                    "chatId": cid,
                    "senderId": user["userId"],
                    "senderName": name,
                    "senderInitials": chat_initials(user, name),
                    "senderGender": message_gender(text(user, "gender")),
                    "typing": data.get("typing") is True,
                },
                copies,
            )
        else:
            ids = list(dict.fromkeys(profile_strings(data.get("messageIds"))))
            if ids:
                rows = await db(ws).chatMessages.find({"chatId": cid, "id": {"$in": ids}}).to_list()
                await mark(ws, user, chat, rows, False, copies=copies)
    elif action in ("", "message", "edit", "delete", "pin", "reaction", "attachments"):
        if action in ("", "message"):
            if not text(data, "text") and not data.get("attachments"):
                return
            action = "send"
        saved = await write(ws, user, cid, data, action, text(data, "messageId"), text(data, "clientId"))
        return dict(socket_frame("ack", cid), message=saved, messageId=saved["id"], clientId=saved["clientId"])


async def authorize_socket(req):
    origin = req.headers.get("origin")
    if origin and origin not in origins:
        raise HTTPException(403)
    query = req.scope["query_string"].decode("utf-8", "replace")
    if re.search(r";|%(?![0-9a-fA-F]{2})", query):
        raise HTTPException(400)
    params = parse_qs(query.replace("+", "%2B"), keep_blank_values=True)
    cid = params.get("chatId", [""])[0].strip()
    if not cid:
        raise HTTPException(400)
    profile = await identify(req)
    _, _, _, user = await resolve_room(db(req), profile, cid)
    return cid, profile, user


async def require_upgrade(req):
    await authorize_socket(req)
    raise HTTPException(426)


rooms = Rooms()


async def connect(ws):
    await rooms.listen(ws)


routes = [WebSocketRoute("/activities/chats/ws", connect), Route("/activities/chats/ws", require_upgrade)]
