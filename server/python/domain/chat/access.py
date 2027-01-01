import base64
from datetime import datetime, timezone

from base.common.bootstrap import db, name_uuid, strings, text
from base.domain.accounts.session import now
from base.domain.accounts.profile import menu
from base.domain.notifications.inbox import hide_sender
from base.domain.notifications.chat import notify_access
from .preview import message_preview, order
from pymongo import ReturnDocument
from pymongo.errors import DuplicateKeyError, PyMongoError
from starlette.exceptions import HTTPException


access_fields = {"status": 1, "accountUserId": 1, "userId": 1, "profileStatus": 1, "name": 1, "initials": 1, "images": 1, "gender": 1, "deletedAtIso": 1, "workspaceGroupId": 1, "blockedUserIds": 1, "city": 1}


def profile_strings(values):
    return [v.strip() for v in values if isinstance(v, str) and v.strip()] if isinstance(values, list) else []


def blocked_ids(user):
    return profile_strings(user.get("blockedUserIds"))


def available(owner, peer, excluded=None):
    return (
        owner and peer and not text(peer, "deletedAtIso")
        and text(peer, "profileStatus").lower() != "deleted"
        and owner.get("workspaceGroupId") == peer.get("workspaceGroupId")
        and peer["userId"] not in (blocked_ids(owner) if excluded is None else excluded)
        and owner["userId"] not in blocked_ids(peer)
    )


def request_room_id(ids, version, pending=False):
    cid = "c-contact-" + base64.urlsafe_b64encode("\n".join(ids).encode()).decode().rstrip("=")
    return cid if version is None else f"{cid}.{version + int(pending)}"


def ordered_pair(members):
    a, b = sorted(members, key=lambda uid: uid.encode("utf-16-be"))
    return [a, b], f"{len(a.encode('utf-16-be')) // 2}:{a}{b}"


def decision(current, actor, command, group):
    action = text(command, "action")
    if action == "request" and group:
        raise HTTPException(400)
    if current and current.get("eventId"):
        raise HTTPException(409)
    if action == "request":
        if current and current["status"] not in ("rejected", "archived"):
            return None
        message = text(command, "message")
        if len(message.encode("utf-16-be")) > 320:
            raise HTTPException(400)
        return {
            "requestedBy": actor, "status": "pending", "requestedAtIso": now(),
            **({"message": message} if message else {}),
        }
    if action not in ("approve", "reject"):
        raise HTTPException(400)
    if not current or current.get("requestedBy") == actor or (current.get("groupChatId") or "") != group:
        raise HTTPException(403)
    status = "approved" if action == "approve" else "rejected"
    if current["status"] == status:
        return None
    if current["status"] != "pending" or current.get("version") is None or command.get("version") != current["version"]:
        raise HTTPException(409)
    return {**current, "status": status, "decidedAtIso": now()}


def message_time(sent):
    return datetime.fromisoformat(sent).astimezone(timezone.utc).strftime("%I:%M %p").lstrip("0")


def owner_key(owner, room):
    return {"_id": "chat-owner-copy:" + name_uuid(owner + "|" + room)}


async def apply_invitation(database, session, row, users):
    creator = row["requestedBy"]
    ids = [row["leftUserId"], row["rightUserId"]]
    peer = ids[1] if ids[0] == creator else ids[0]
    pending = row["status"] == "pending"
    room_id = row.get("groupChatId") or request_room_id(ids, row["version"], pending)
    rooms = database.chats
    sent = row["requestedAtIso"]
    base = dict(id=room_id, channelType="contact", unread=0, revision=1, dateIso=sent, lastMessage="", lastSenderId="")
    key = owner_key(creator, room_id)
    if pending:
        fields = dict(base, contactGroup=False, ownerUserId=creator, memberIds=[creator], createdBy=creator,
                      createdAtIso=sent, title=text(users[peer], "name"), avatar=text(users[peer], "initials"))
        if row.get("message"):
            sender, mid = users[creator], room_id + "-request"
            msg = dict(chatId=room_id, id=mid, clientId="", sender=text(sender, "name") or creator,
                       senderAvatar={"id": creator, **strings(sender, "initials gender")}, text=row["message"],
                       sentAtIso=sent, time=message_time(sent),
                       mine=False, reactions=[], readBy=[], attachments=[], messageSenderUserIds=[creator], messageReadByUserIds=[])
            await database.chatMessages.update_one(
                {"_id": "chat-message:" + room_id + ":" + mid}, {"$setOnInsert": msg}, session=session, upsert=True
            )
            fields.update(lastMessageId=mid, lastSenderId=creator, lastMessage=row["message"])
        await rooms.update_one(key, {"$setOnInsert": fields, "$addToSet": {"pendingMemberIds": peer}}, session=session, upsert=True)
        return
    active = {"id": room_id, "archivedAtIso": None}
    remove = {"$pull": {"pendingMemberIds": peer}}
    if row["status"] == "rejected":
        await rooms.update_many({**active, "pendingMemberIds": peer}, remove, session=session)
        return
    room = await rooms.find_one_and_update(
        {**key, "archivedAtIso": None, "channelType": "contact"},
        {"$addToSet": {"memberIds": peer}, **remove, "$inc": {"revision": 1}},
        session=session, return_document=ReturnDocument.AFTER,
    )
    if not room:
        raise HTTPException(409)
    group = bool(row.get("groupChatId") or room.get("contactGroup"))
    if group:
        ids = list(room["memberIds"])
        async for copy in rooms.find(active, {"memberIds": 1}, session=session):
            ids.extend(copy.get("memberIds") or [])
        room["memberIds"] = list(dict.fromkeys(uid.strip() for uid in ids if uid.strip()))
    if group or len(room["memberIds"]) > 2:
        excluded = set(blocked_ids(users[peer]))
        query = {"userId": {"$in": room["memberIds"]}}
        async for member in database.users.find(query, {"userId": 1, "blockedUserIds": 1}, session=session):
            if peer in blocked_ids(member) or member["userId"] in excluded:
                raise HTTPException(409)
        if group and not room.get("contactGroup"):
            creation = dict(contactGroup=True, groupCreatedBy=creator, groupCreatedAtIso=row["decidedAtIso"])
            await rooms.update_many({**active, "contactGroup": {"$ne": True}}, {"$set": creation}, session=session)
            room.update(creation)
    state = dict(memberIds=room["memberIds"], invitedByUserId=creator,
                 invitedAtIso=sent, **strings(room, "dateIso lastMessageId lastMessage lastSenderId lastSubjectUserId"))
    if group:
        state["pendingMemberIds"] = room.get("pendingMemberIds") or []
    fields = {**base, **state, "contactGroup": group, "ownerUserId": peer,
              "title": text(users[creator], "name"), "avatar": text(users[creator], "initials")}
    for field in ("createdBy", "createdAtIso", "groupCreatedBy", "groupCreatedAtIso"):
        if room.get(field):
            fields[field] = room[field]
    target = owner_key(peer, room_id)
    saved = await rooms.update_one(target, {"$setOnInsert": fields}, session=session, upsert=True)
    if group:
        if saved.matched_count:
            await rooms.update_one({**target, "archivedAtIso": {"$ne": None}},
                                   {"$set": state, "$unset": {"archivedAtIso": ""}, "$inc": {"revision": 1}}, session=session)
        await rooms.update_many(
            {**active, "memberIds": {"$not": {"$all": room["memberIds"]}}},
            {"$set": {"contactGroup": True}, "$addToSet": {"memberIds": {"$each": room["memberIds"]}}, "$inc": {"revision": 1}},
            session=session,
        )
        await rooms.update_many({**active, "pendingMemberIds": peer}, remove, session=session)


async def change_access(req, actor, target, command):
    if not target or target == actor:
        raise HTTPException(404)
    if any(command.get(k) is not None and not isinstance(command[k], str) for k in ("action", "message", "groupChatId")):
        raise HTTPException(400)
    version = command.get("version")
    if version is not None and (type(version) is not int or not -(2**63) <= version < 2**63):
        raise HTTPException(400)
    database = db(req)
    ids, pair = ordered_pair([actor, target])
    group = command.get("groupChatId") or ""
    key = {"_id": group + ":" + pair if group else pair}

    async def write(session):
        query = {"userId": {"$in": ids}}
        people = {u["userId"]: u async for u in database.users.find(query, access_fields, session=session)}
        action = command.get("action")
        if action in ("block", "unblock"):
            return await personal_block(database, session, people, actor, target, action == "block")
        if not available(people.get(actor), people.get(target)):
            raise HTTPException(404)
        access = database.chatAccess
        current = await access.find_one(key, session=session)
        draft = decision(current, actor, command, group)
        row, pending_count = current, None
        if draft:
            if current and (current.get("version") is None or current["version"] == 2**63 - 1):
                raise HTTPException(409)
            version = current["version"] + 1 if current else 0
            row = dict(draft, **key, leftUserId=ids[0], rightUserId=ids[1], version=version)
            if current:
                saved = await access.replace_one({**key, "version": current["version"]}, row, session=session)
                if not saved.matched_count:
                    raise HTTPException(409)
            else:
                await access.insert_one(row, session=session)
            await apply_invitation(database, session, row, people)
            await notify_access(req, session, row, actor, people[target])
            pending = row["status"] == "pending"
            count = await pending_counter(database, session, target if pending else actor, 1 if pending else -1)
            if not pending:
                pending_count = count
        return (None if text(command, "action") == "reject" else group), pending_count, None

    return await transaction(database, write)


async def transaction(database, write):
    try:
        async with database.client.start_session() as session:
            return await session.with_transaction(write)
    except DuplicateKeyError:
        raise HTTPException(409)
    except PyMongoError:
        raise HTTPException(503)


def increments(chat, delta):
    inc = {"activities.chats": delta, "activities.chat.all": delta}
    if chat.get("channelType") == "contact":
        inc["activities.chat.contacts"] = delta
    elif chat.get("channelType") in ("appSupport", "supportCase"):
        inc["activities.chat.appSupport"] = delta
    return inc


async def pending_counter(database, session, uid, delta):
    count = {"$add": [{"$ifNull": ["$contactRequestsPending", 0]}, delta]}
    updated = await database.users.find_one_and_update(
        {"userId": uid}, [{"$set": {"contactRequestsPending": {"$max": [0, count]}}}],
        projection={"_id": 0, "contactRequestsPending": 1}, session=session, return_document=ReturnDocument.AFTER,
    )
    if not updated:
        raise HTTPException(503)
    return updated["contactRequestsPending"]


def invitation_id(row):
    return row.get("groupChatId") or request_room_id(
        [row["leftUserId"], row["rightUserId"]], row.get("version"), row["status"] == "pending"
    )


async def retire(database, session, row, actor, stamp):
    version = row.get("version")
    if version == 2**63 - 1:
        raise HTTPException(409)
    fields = {"status": "archived", "decidedAtIso": stamp, "version": version + 1 if version is not None else 0}
    saved = await database.chatAccess.update_one(
        {"_id": row["_id"], "version": version, "status": row["status"]},
        {"$set": fields, "$unset": {"message": ""}}, session=session,
    )
    if not saved.matched_count:
        raise HTTPException(409)
    if row["status"] == "pending":
        peer = row["rightUserId"] if row["requestedBy"] == row["leftUserId"] else row["leftUserId"]
        if row.get("groupChatId"):
            await database.chats.update_many(
                {"id": row["groupChatId"], "archivedAtIso": None, "pendingMemberIds": peer},
                {"$pull": {"pendingMemberIds": peer}}, session=session,
            )
        count = await pending_counter(database, session, peer, -1)
        if peer == actor:
            return count


async def archive(database, session, room, stamp):
    uid = room["ownerUserId"]
    fields = {"unread": 0, "archivedAtIso": stamp}
    if not text(room, "lastMessageId") and text(room, "lastMessage"):
        latest = await database.chatMessages.find_one(
            {"chatId": room["id"], "sentAtIso": {"$lte": stamp}}, sort=order, session=session
        )
        if latest and message_preview(latest)["lastMessage"] == room["lastMessage"]:
            fields["lastMessageId"] = latest["id"]
    old = await database.chats.find_one_and_update(
        {"_id": room["_id"], "ownerUserId": uid, "archivedAtIso": None},
        {"$set": fields, "$inc": {"revision": 1}},
        projection={"unread": 1}, session=session,
    )
    delta = -max(0, (old or {}).get("unread") or 0)
    if delta:
        await database.users.update_one({"userId": uid}, {"$inc": increments(room, delta)}, session=session)


async def personal_block(database, session, people, actor, target, block):
    owner, peer = people.get(actor), people.get(target)
    if not owner:
        raise HTTPException(404)
    existing = target in blocked_ids(owner)
    if not existing and block and (not peer or owner.get("workspaceGroupId") != peer.get("workspaceGroupId")):
        raise HTTPException(404)
    ids, _ = ordered_pair([actor, target])
    stamp, pending = now(), None
    if existing or block:
        query = {"leftUserId": ids[0], "rightUserId": ids[1], "eventId": {"$exists": False},
                 "status": {"$in": ["pending", "approved"]}}
        async for row in database.chatAccess.find(query, session=session):
            if row.get("groupChatId") and row["status"] == "approved":
                continue
            if not row.get("groupChatId"):
                match = {"channelType": "contact", "contactGroup": {"$ne": True}, "archivedAtIso": None,
                         "$or": [{"id": invitation_id(row)}, {"memberIds": {"$all": ids, "$size": 2}}]}
                await database.chats.update_many(
                    {**match, "ownerUserId": target, "memberIds": actor},
                    {"$pull": {"memberIds": actor}, "$set": {"title": "", "avatar": "", "lastSenderId": ""}, "$inc": {"revision": 1}},
                    session=session,
                )
                projection = {"ownerUserId": 1, "channelType": 1, "id": 1, "lastMessage": 1, "lastMessageId": 1}
                async for room in database.chats.find({**match, "ownerUserId": actor}, projection, session=session):
                    await archive(database, session, room, stamp)
            count = await retire(database, session, row, actor, stamp)
            if count is not None:
                pending = count
    hidden = owner.get("blockedUserIds") or []
    if existing != block:
        matches = [v for v in hidden if isinstance(v, str) and v.strip() == target]
        update = {"$addToSet": {"blockedUserIds": target}} if block else {"$pull": {"blockedUserIds": {"$in": matches}}}
        saved = await database.users.find_one_and_update(
            {"userId": actor}, update, projection={"blockedUserIds": 1}, session=session, return_document=ReturnDocument.AFTER,
        )
        if not saved:
            raise HTTPException(503)
        hidden = saved.get("blockedUserIds") or []
    hide = block or actor in blocked_ids(peer or {})
    await hide_sender(database, session, text(owner, "accountUserId") or actor, target, hide)
    await hide_sender(database, session, text(peer or {}, "accountUserId") or target, actor, hide)
    return None, pending, hidden


async def leave(database, user, room_id):
    actor = text(user, "accountUserId") or text(user, "userId")
    if not actor or actor == "anonymousUser":
        raise HTTPException(401)

    async def write(session):
        query = {"id": room_id, "ownerUserId": actor, "channelType": "contact"}
        room = await database.chats.find_one(query, session=session)
        if not room or actor not in room.get("memberIds", []):
            raise HTTPException(404)
        if not room.get("archivedAtIso"):
            stamp, keys = now(), []
            for peer in room["memberIds"] + (room.get("pendingMemberIds") or []):
                if peer == actor:
                    continue
                _, pair = ordered_pair([actor, peer])
                keys.append(pair)
                if room.get("contactGroup"):
                    keys.append(room_id + ":" + pair)
            if keys:
                match = {"_id": {"$in": keys}, "status": {"$in": ["approved", "pending"]}}
                async for row in database.chatAccess.find(match, session=session):
                    if invitation_id(row) != room_id or (row["status"] == "pending" and row["requestedBy"] != actor):
                        continue
                    await retire(database, session, row, actor, stamp)
            await database.chats.update_many(
                {"id": room_id, "ownerUserId": {"$ne": actor}, "memberIds": actor, "archivedAtIso": None},
                {"$pull": {"memberIds": actor}, "$inc": {"revision": 1}}, session=session,
            )
            await archive(database, session, room, stamp)
        updated = await database.users.find_one({"userId": actor}, {"activities": 1}, session=session)
        if not updated:
            raise HTTPException(503)
        counts = menu(updated)
        return {"chats": counts["chats"], "chatCounters": counts["chat"]}

    return await transaction(database, write)
