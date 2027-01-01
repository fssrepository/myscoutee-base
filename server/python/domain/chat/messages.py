import json
import logging
import time
import uuid

from base.common.bootstrap import db, is_demo, name_uuid, strings, text
from base.domain.access.policy import authorize, chat_actions
from base.domain.accounts.purge import HIDDEN_PREVIEW, redact_replies
from base.domain.accounts.session import body, identify, now
from base.domain.notifications.chat import notify
from base.domain.notifications.inbox import unread
from redis.exceptions import RedisError
from pymongo import UpdateOne
from pymongo.errors import DuplicateKeyError, PyMongoError
from starlette.exceptions import HTTPException
from starlette.responses import JSONResponse
from starlette.routing import Route

from .preview import message_preview, order
from .access import access_fields, blocked_ids, increments, message_time, owner_key, profile_strings
from .polls import merge_votes, map_votes, voters
from .chats import approved_pair, avatar, bounds, chat_initials, fetch, message_instant, read_cursor, profiles, resolve_room, visibility

stream = "activities:chat:messages"


async def activity_recipients(database, copies, sender):
    owners = {c["ownerUserId"] for c in copies if c.get("ownerUserId")}
    if copies and not (copies[0].get("channelType") == "contact" and not copies[0].get("contactGroup") and len(copies) <= 2):
        query = {"$or": [{"userId": sender}, {"userId": {"$in": list(owners)}, "blockedUserIds": sender}]}
        try:
            async for user in database.users.find(query, {"userId": 1, "blockedUserIds": 1}):
                if user["userId"] == sender:
                    owners.difference_update(blocked_ids(user))
                else:
                    owners.discard(user["userId"])
        except PyMongoError:
            return {}
    return dict.fromkeys(owners, True)


async def publish(req, event, copies=None):
    if copies is not None:
        event["recipientIds"] = await activity_recipients(db(req), copies, event["senderId"])
        if not event["recipientIds"]:
            return
    redis = req.app.state.redis
    try:
        await redis.xadd(
            stream,
            {"payload": json.dumps(event), "demo": str(is_demo(req)).lower()},
            minid=str(int(time.time() * 1000) - 2592000000) + "-0",
            approximate=True,
        )
    except RedisError:
        logging.getLogger(__name__).warning("Unable to publish chat stream event")


def _missing(user):
    return not user or text(user, "status").lower() == "d" or text(user, "profileStatus").lower() == "deleted"


def message_gender(value):
    gender = value.lower()
    if gender in ("system", "deleted"):
        return gender
    return "woman" if gender.startswith(("w", "f")) else "man"


def icon(record, people):
    uid = text(record, "id")
    user = people.get(uid)
    deleted = uid and _missing(user)
    gender = "deleted" if deleted else message_gender(text(record, "gender"))
    return {
        "id": uid,
        "initials": "DU" if deleted else text(record, "initials"),
        "gender": gender,
        "imageUrl": "" if gender == "deleted" else next(iter(profile_strings((user or {}).get("images"))), ""),
    }


def reaction_view(row, people):
    reaction = strings(row, "emoji userId userName userInitials userGender reactedAtIso")
    uid = reaction["userId"]
    if uid and _missing(people.get(uid)):
        reaction.update(userName="Deleted user", userInitials="DU", userGender="deleted")
    else:
        reaction["userGender"] = message_gender(reaction["userGender"])
    return reaction


def poll_view(item, people, hidden=None):
    def profile(uid):
        user = people.get(uid)
        if _missing(user):
            return dict(name="Deleted user", initials="DU", gender="deleted", imageUrl="")
        if hidden:
            return None
        name = text(user, "name") or uid
        fields = icon(dict(id=uid, initials=chat_initials(user, name), gender=user.get("gender")), people)
        del fields["id"]
        return dict(name=name, **fields)

    return map_votes(item, hidden, profile)


async def prepare_polls(database, attachments):
    people = await profiles(database, voters(attachments))
    return [poll_view(item, people) for item in attachments]


def _message_profiles(rows):
    ids = {text(a, "id") for r in rows for a in [r.get("senderAvatar"), *(r.get("readBy") or [])] if a and a.get("id")}
    for row in rows:
        ids.update(text(row, key) for key in ("subjectUserId", "deletedByUserId", "pinnedByUserId"))
        ids.update(text(a, "userId") for a in row.get("reactions") or [])
        ids.update(text(a, "ownerUserId") for a in row.get("attachments") or [] if isinstance(a, dict))
        ids.update(voters(row.get("attachments") or []))
        if isinstance(quote := row.get("replyTo"), dict):
            ids.update([text(quote, "subjectUserId"), text(quote, "senderId")])
    ids.discard("")
    return ids


async def project(database, rows, user, room):
    people = await profiles(database, _message_profiles(rows), access_fields)
    return _render_messages(rows, user, room, people)


async def message_delivery(database, message, user, copies):
    ids = _message_profiles([message])
    owners = {room["ownerUserId"] for room in copies if room.get("ownerUserId")}
    members = owners.union(uid for room in copies for uid in profile_strings(room.get("memberIds")))
    people = await profiles(database, ids | members | {user["userId"]}, access_fields)
    room = dict(memberIds=list(members))

    def render(viewer):
        return _render_messages([message], viewer, room, people)[0]

    affected = set()
    for uid, person in people.items():
        for peer in blocked_ids(person):
            if peer in ids:
                affected.add(uid)
            if uid in ids:
                affected.add(peer)
    event = dict(render(dict(userId="")), type="message", chatId=message["chatId"])
    del event["mine"]
    views = {uid: render(people[uid]) for uid in affected & members if uid in people}
    if views:
        event["viewerMessages"] = views
    if copies and copies[0].get("channelType") == "contact":
        event["recipientIds"] = dict.fromkeys(owners, True)
    return render(user), event


def _render_messages(rows, user, room, people):
    _, blocked, shared, notice = visibility(people, user, room)

    def hidden(uid):
        return uid and uid != user["userId"] and blocked(uid)

    items = []
    for r in rows:
        sender = icon(r.get("senderAvatar") or {}, people)
        deleted = bool(r.get("deletedAtIso"))
        content = {} if deleted else r
        quote = content["replyTo"] if isinstance(content.get("replyTo"), dict) else {}
        reply = strings(quote, "id sender text") if text(quote, "id") else None
        if reply:
            reply["text"] = notice(reply["text"], text(quote, "subjectUserId"))
            if (author := text(quote, "senderId")) and hidden(author) and not shared(author):
                reply["sender"] = ""
        restricted = hidden(sender["id"])
        view = {
            **strings(r, "id clientId sentAtIso deletedAtIso deletedByUserId deletedByName"),
            **strings(content, "editedAtIso pinnedAtIso pinnedByUserId"),
            "text": notice(text(content, "text"), text(content, "subjectUserId")),
            "senderId": sender["id"],
            "senderName": "Deleted user" if sender["gender"] == "deleted" else text(r, "sender"),
            "senderInitials": sender["initials"],
            "senderGender": sender["gender"],
            "senderImageUrl": sender["imageUrl"],
            "mine": sender["id"] == user["userId"],
            "readBy": [icon(a, people) for a in content.get("readBy") or [] if not hidden(text(a, "id"))],
            "replyTo": reply,
            "reactions": [
                reaction_view(a, people) for a in content.get("reactions") or [] if not hidden(text(a, "userId"))
            ],
            "attachments": [] if restricted else [
                poll_view(dict(attachment_text(a), sizeBytes=a.get("sizeBytes")), people, hidden)
                for a in content.get("attachments") or [] if isinstance(a, dict) and not hidden(text(a, "ownerUserId"))
            ],
        }
        if hidden(view["pinnedByUserId"]):
            view["pinnedByUserId"] = ""
        if hidden(view["deletedByUserId"]):
            view["deletedByUserId"] = view["deletedByName"] = ""
        if restricted:
            view["clientId"] = view["senderId"] = ""
            if not shared(sender["id"]):
                view.update(senderHidden=True, senderName="", senderInitials="", senderGender="", senderImageUrl="")
        items.append(view)
    return items


async def mark(req, user, chat, rows, whole, target="", copies=None):
    database, uid, cid = db(req), user["userId"], chat["id"]
    reader = icon(dict(avatar(user), initials=chat_initials(user, text(user, "name") or uid)), {uid: user})
    image = reader.pop("imageUrl")
    ids, ts = [], now()
    match = {
        "chatId": cid,
        "senderAvatar.id": {"$ne": uid},
        "messageReadByUserIds": {"$ne": uid},
        "deletedAtIso": {"$in": [None, ""]},
    }
    recipient = text(user, "accountUserId") or uid
    alerts = {"recipientUserId": recipient, "hiddenByBlock": {"$ne": True}, "kind": "chat-message", "sourceType": "chat", "sourceId": cid, "readAtIso": None}
    update = {"$addToSet": {"readBy": reader, "messageReadByUserIds": uid}}
    for row in rows:
        key = text(row, "id")
        if (
            not key or (target and target != key) or text(row, "deletedAtIso")
            or text(row.get("senderAvatar") or {}, "id") == uid
            or uid in (row.get("messageReadByUserIds") or [])
            or any(text(a, "id") == uid for a in row.get("readBy") or [])
        ):
            continue
        if not whole:
            seen = await database.chatMessages.update_one(dict(match, id=key), update)
            if not seen.modified_count:
                continue
            row["readBy"] = [*(row.get("readBy") or []), reader]
            row["messageReadByUserIds"] = [*(row.get("messageReadByUserIds") or []), uid]
        ids.append(key)
    if not whole:
        if not ids:
            return None
        alerts["payload.messageId"] = {"$in": ids}
    changed = await database.userNotifications.update_many(
        alerts,
        [
            {
                "$set": {
                    "readAtIso": ts,
                    "updatedDate": ts,
                    "updatedUser": {"$literal": recipient},
                    "revision": {"$add": [{"$ifNull": ["$revision", 1]}, 1]},
                }
            }
        ],
    )
    if changed.modified_count:
        await database.users.update_one({"userId": recipient}, {"$inc": {"activities.notifications": -changed.modified_count}})
    owner = chat.get("ownerUserId") == uid
    if whole:
        previous = owner and (chat.get("unread") or 0) > 0
        if not previous and not ids:
            return None
        seen = await database.chatMessages.update_many(match, update)
        if not previous and not seen.modified_count:
            return None
    left = 0
    if owner:
        remaining = 0 if whole else {"$max": [0, {"$subtract": ["$unread", len(ids)]}]}
        previous = await database.chats.find_one_and_update(
            {"ownerUserId": uid, "id": cid, "archivedAtIso": None, "unread": {"$gt": 0}},
            [{"$set": {"unread": remaining, "revision": {"$add": [{"$max": [1, "$revision"]}, 1]}}}],
        )
        if previous:
            before = previous["unread"]
            left = 0 if whole else max(0, before - len(ids))
            await database.users.update_one({"userId": uid}, {"$inc": increments(previous, left - before)})
    if ids:
        await publish(
            req,
            {
                "type": "read",
                "chatId": cid,
                "senderId": uid,
                "senderInitials": reader["initials"],
                "senderGender": reader["gender"],
                "senderImageUrl": image,
                "messageIds": ids,
                "readAtIso": ts,
                "unread": left,
            },
            [chat] if copies is None else copies,
        )
    return {
        "userId": uid,
        "userInitials": reader["initials"],
        "userGender": reader["gender"],
        "userImageUrl": image,
        "messageIds": ids,
        "readAtIso": ts,
        "unread": left,
    }


def archived_text(row, cutoff):
    def visible(at):
        instant = message_instant(at)
        return instant is not None and instant <= cutoff

    if row.get("deletedAtIso") or not row.get("editedAtIso") or visible(row["editedAtIso"]):
        return
    for version in reversed(row.get("previousText") or []):
        if version is not None and visible(version.get("editedAtIso") or row.get("sentAtIso")):
            row.update(text=version["text"], editedAtIso=version.get("editedAtIso") or "")
            return
    row.update(text="Message unavailable", editedAtIso="")


async def messages(req, user, cid, q, reading, database=None):
    database = db(req) if database is None else database
    start, size = bounds(q, 20)
    chat, copies, _, user = await resolve_room(database, user, cid, history=True)
    uid = user["userId"]
    match = {"chatId": chat["id"]}
    if chat.get("archivedAtIso"):
        match["sentAtIso"] = {"$lte": chat["archivedAtIso"]}
    anchor = read_cursor(text(q, "cursor"))
    target = text(q, "targetMessageId")
    collection = database.chatMessages
    if target:
        item = await collection.find_one({**match, "id": target}, {"sentAtIso": 1})
        if not item:
            raise HTTPException(404)
        if not text(q, "cursor"):
            date = text(item, "sentAtIso")
            query = {**match, "$or": [{"sentAtIso": {"$gt": date}}, {"sentAtIso": date, "id": {"$gt": target}}]}
            newer = await collection.count_documents(query)
            if newer >= size:
                boundary = await collection.find_one(
                    query, {"_id": 0, "id": 1, "sentAtIso": 1}, sort=[("sentAtIso", 1), ("id", 1)], skip=newer % size
                )
                if boundary:
                    anchor = {"id": boundary["id"], "at": boundary["sentAtIso"]}
    rows, total, cursor = await fetch(collection, match, order, start, size, anchor)
    if chat.get("archivedAtIso"):
        cutoff = message_instant(chat["archivedAtIso"])
        for row in rows:
            archived_text(row, cutoff)
    read = await mark(req, user, chat, rows, start == 0 and not target and not anchor.get("at"), target, copies) if rows and reading and not chat.get("archivedAtIso") else None
    return {
        "items": await project(database, rows, user, chat), "total": total, "nextCursor": cursor,
        "read": read,
        "notificationUnread": await unread(database, text(user, "accountUserId") or uid),
    }


def pending_reply(value):
    key = text(value, "id") if isinstance(value, dict) else ""
    return dict(id=key, sender="", text="") if key else None


async def finish_reply(rows, message, value):
    key = message["replyTo"]["id"]
    source = await rows.find_one(
        {"chatId": message["chatId"], "id": key},
        {"senderAvatar": 1, "sender": 1, "deletedAtIso": 1, "subjectUserId": 1, "text": 1},
    )
    unavailable = dict(id=key, sender="Deleted user", text="Message unavailable")
    reply = unavailable
    if source and not text(source, "deletedAtIso"):
        if subject := text(source, "subjectUserId"):
            reply = dict(id=key, subjectUserId=subject, sender="System", text=text(source, "text"))
        else:
            reply = dict(id=key, sender=text(source, "sender"), text=text(value, "text"))
        if author := text(source.get("senderAvatar") or {}, "id"):
            reply["senderId"] = author
    match = {"_id": message["_id"], "replyTo.id": key, "replyTo.sender": "", "replyTo.text": ""}
    result = await rows.update_one(match, {"$set": {"replyTo": reply}})
    return reply if result.matched_count else unavailable


async def save_change(database, message, change):
    rows = database.chatMessages
    match = {"_id": message["_id"], "chatId": message["chatId"]}
    for field in ("editedAtIso", "deletedAtIso"):
        match[field] = message.get(field) or {"$in": [None, ""]}
    if message.get("replyTo") is not None:
        match["replyTo.text"] = message["replyTo"].get("text")
    if change.get("deletedAtIso"):
        change = dict(change, readBy=[], messageReadByUserIds=[], reactions=[], messageReactionUserIds=[])
    try:
        result = await rows.update_one(match, {"$set": change})
        if not result.matched_count:
            raise HTTPException(409)
        if change.get("deletedAtIso"):
            await redact_replies(rows, message)
            await database.chats.update_many(
                {"id": message["chatId"], "archivedAtIso": {"$ne": None}, "lastMessageId": message["id"]},
                HIDDEN_PREVIEW,
            )
    except PyMongoError as error:
        raise HTTPException(503) from error
    message.update(change)


def attachment_text(value):
    item = strings(value, "id type title entityId assetType ownerUserId status unavailableReason subtitle description url previewUrl mimeType")
    if item["status"] != "unavailable":
        item["status"] = "available"
    return item


def normalize_attachments(values):
    if not isinstance(values, list):
        raise HTTPException(400)
    items = []
    for value in values:
        if not isinstance(value, dict):
            continue
        item = attachment_text(value)
        if not item["type"] or not (item["title"] or item["url"] or item["previewUrl"]):
            continue
        item["id"] = item["id"] or str(uuid.uuid4())
        size = value.get("sizeBytes")
        if type(size) is int:
            item["sizeBytes"] = max(0, size)
        items.append(item)
    return items


def attachment_fields(attachments):
    keys = {}
    for item in attachments:
        if isinstance(item, dict):
            kind, entity = text(item, "type").lower(), text(item, "entityId")
            if kind and entity:
                keys[kind + ":" + entity] = None
    return dict(attachments=attachments, messageAttachmentKeys=list(keys), pollVoterUserIds=voters(attachments, for_index=True))


async def write(req, user, cid, data, action="send", key="", client=""):
    try:
        return await _write(req, user, cid, data, action, key.strip(), client.strip())
    except PyMongoError as error:
        raise HTTPException(503) from error


async def ensure_owners(database, copies, actor, cid):
    members = dict.fromkeys([actor, *(uid for c in copies for uid in profile_strings(c.get("memberIds")))])
    for copy in copies:
        members.pop(copy.get("ownerUserId"), None)
    for uid in members:
        count = await database.chatMessages.count_documents({
            "chatId": cid, "senderAvatar.id": {"$ne": uid}, "readBy.id": {"$ne": uid},
        })
        key = owner_key(uid, cid)
        copy = {**copies[0], **key, "ownerUserId": uid, "unread": min(count, 2**31 - 1)}
        await database.chats.update_one(key, {"$setOnInsert": copy}, upsert=True)
        copies.append(copy)


def message_change(msg, action, data, attachments, author, name, ts):
    uid = author["id"]
    if action in ("edit", "delete") and text(msg.get("senderAvatar") or {}, "id") != uid:
        raise HTTPException(403)
    if text(msg, "deletedAtIso") and action in ("edit", "attachments"):
        raise HTTPException(400)
    if action == "edit":
        content = text(data, "text")
        if msg.get("text") == content:
            return None
        previous = list(msg.get("previousText") or [])
        previous.append({"text": msg.get("text") or "", "editedAtIso": msg.get("editedAtIso") or ""})
        change = {"text": content, "editedAtIso": ts, "previousText": previous}
    elif action == "delete":
        change = {
            "text": "",
            "deletedAtIso": ts,
            "previousText": [],
            "deletedByUserId": uid,
            "deletedByName": name,
            **attachment_fields([]),
            "replyTo": None,
            "editedAtIso": "",
            "pinnedAtIso": "",
            "pinnedByUserId": "",
        }
    elif action == "pin":
        change = {
            "pinnedAtIso": ts if data.get("pinned") else "",
            "pinnedByUserId": uid if data.get("pinned") else "",
        }
    elif action == "attachments":
        merged = merge_votes(msg.get("attachments") or [], attachments, uid)
        change = attachment_fields(merged)
    elif action == "reaction":
        reactions = [r for r in msg.get("reactions") or [] if text(r, "userId") != uid]
        if text(data, "emoji"):
            reactions.append(
                {
                    "userId": uid,
                    "userName": name,
                    "userInitials": author["initials"],
                    "userGender": author["gender"],
                    "emoji": text(data, "emoji"),
                    "reactedAtIso": ts,
                }
            )
        ids = dict.fromkeys(text(row, "userId") for row in reactions)
        change = {"reactions": reactions, "messageReactionUserIds": [key for key in ids if key]}
    else:
        raise HTTPException(404)
    return change


async def _write(req, user, cid, data, action, key, client):
    if action not in chat_actions:
        raise HTTPException(404)
    if action != "send" and not key:
        raise HTTPException(400)
    if data.get("pinned") is not None and not isinstance(data["pinned"], bool):
        raise HTTPException(400)
    if any(data.get(k) is not None and not isinstance(data[k], str) for k in ("text", "emoji")):
        raise HTTPException(400)
    content = text(data, "text")
    values = data.get("attachments")
    attachments = normalize_attachments([] if values is None else values)
    if not content and (action == "edit" or (action == "send" and not attachments)):
        raise HTTPException(400)
    database, profile_id = db(req), user["userId"]
    chat, copies, _, user = await resolve_room(database, user, cid, missing_status=403)
    uid, cid = user["userId"], chat["id"]
    await authorize(database, chat_actions[action], uid, uid, cid, actorCanAccessChat=True)
    if text(req.query_params, "userId") not in ("", uid, profile_id):
        raise HTTPException(403)
    ts = now()
    if action in ("send", "attachments"):
        attachments = await prepare_polls(database, attachments)
    rows = database.chatMessages
    name = text(user, "name") or uid
    author = icon(dict(avatar(user), initials=chat_initials(user, name)), {uid: user})
    if action == "send":
        members = set(profile_strings(chat.get("memberIds")))
        if chat.get("channelType") == "contact" and not chat.get("contactGroup") and len(members) == 2:
            for peer in members - {uid}:
                await approved_pair(database, [uid, peer])
        await ensure_owners(database, copies, uid, cid)
        if client:
            key = name_uuid(uid + "\n" + client)
        else:
            key = str(uuid.uuid4())
        msg = {
            "_id": f"chat-message:{cid}:{key}",
            "chatId": cid,
            "id": key,
            "clientId": client,
            "sender": name,
            "senderAvatar": {k: author[k] for k in ("id", "initials", "gender")},
            "text": content,
            "sentAtIso": ts,
            "time": message_time(ts),
            "mine": False,
            "replyTo": pending_reply(data.get("replyTo")),
            "reactions": [],
            "readBy": [],
            **attachment_fields(attachments),
            "messageReactionUserIds": [],
            "messageSenderUserIds": [uid],
            "messageReadByUserIds": [],
        }
        try:
            await rows.insert_one(msg)
        except DuplicateKeyError:
            if not client:
                raise
            saved = await rows.find_one({"_id": msg["_id"], "senderAvatar.id": uid})
            if not saved:
                raise HTTPException(503)
            return (await project(database, [saved], user, chat))[0]
        if msg["replyTo"]:
            msg["replyTo"] = await finish_reply(rows, msg, data["replyTo"])
    else:
        msg = await rows.find_one({"chatId": cid, "id": key})
        if not msg:
            raise HTTPException(404)
        change = message_change(msg, action, data, attachments, author, name, ts)
        if change is None:
            return (await project(database, [msg], user, chat))[0]
        await save_change(database, msg, change)
    latest = msg if action == "send" else await rows.find_one({"chatId": cid}, sort=order)
    summary = message_preview(latest) if latest else None
    changes, updates = [], []
    for copy in copies if summary else ():
        sender = copy["ownerUserId"] == uid
        update = {"$set": summary.copy(), "$inc": {"revision": 1}}
        if action == "send":
            previous = max(0, copy.get("unread") or 0)
            delta = -previous if sender else int(previous < 2**31 - 1)
            if sender:
                update["$set"]["unread"] = 0
            elif delta:
                update["$inc"]["unread"] = 1
            if delta:
                changes.append(UpdateOne({"userId": copy["ownerUserId"]}, {"$inc": increments(copy, delta)}))
        updates.append(UpdateOne({"_id": copy["_id"], "archivedAtIso": None}, update))
    if updates:
        await database.chats.bulk_write(updates, ordered=False)
    if changes:
        await database.users.bulk_write(changes, ordered=False)
    view, event = await message_delivery(database, msg, user, copies)
    await publish(req, event)
    if action == "send":
        await notify(req, cid, copies, event)
    return view


async def handle(req):
    user, cid = await identify(req), req.path_params["chat_id"]
    if req.method == "GET":
        if "userId" not in req.query_params:
            raise HTTPException(400)
        try:
            return JSONResponse(await messages(req, user, cid, req.query_params, True))
        except PyMongoError as error:
            raise HTTPException(503) from error
    if req.path_params.get("action") == "send":
        raise HTTPException(404)
    action = req.path_params.get("action", "send")
    data = {} if action == "delete" else await body(req, allow_null=True)
    return JSONResponse(await write(req, user, cid, data, action, req.path_params.get("id", "")))


routes = [
    Route("/activities/chats/{chat_id}/messages", handle, methods=["GET", "POST"]),
    Route("/activities/chats/{chat_id}/messages/{id}/{action}", handle, methods=["POST"]),
]
