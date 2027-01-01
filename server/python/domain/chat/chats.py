import json
import re
from datetime import datetime, timezone

from .preview import chat_date
from base.common.bootstrap import db, integer, strings, text
from base.domain.accounts.profile import menu
from base.domain.chat.access import access_fields, available, blocked_ids, change_access, invitation_id, leave, ordered_pair, owner_key, profile_strings, request_room_id
from base.domain.accounts.session import body, identify, now
from pymongo.errors import PyMongoError
from starlette.exceptions import HTTPException
from starlette.responses import JSONResponse
from starlette.routing import Route

profile_fields = {
    "_id": 0,
    "userId": 1,
    "name": 1,
    "initials": 1,
    "gender": 1,
    "images": 1,
    "status": 1,
    "profileStatus": 1,
}


def page_flags(q):
    def flag(raw):
        if raw in ("", "0", "f", "F", "false", "False", "FALSE"):
            return False
        if raw in ("1", "t", "T", "true", "True", "TRUE"):
            return True
        raise HTTPException(400)

    return flag(q.get("adminServiceOnly", "")), flag(q.get("pendingOnly", ""))


def known_revision(value):
    if not value:
        return None
    match = re.fullmatch(r"([+-]?)0*([0-9]{1,19})", value)
    if not match:
        raise HTTPException(400)
    number = int(match[1] + match[2])
    if not -(2**63) <= number < 2**63:
        raise HTTPException(400)
    return number


def bounds(q, default=10):
    raw = str(q.get("cursor", "")).strip()
    start = int(raw) if re.fullmatch(r"\+?[0-9]{1,10}", raw) else 0
    if start > 2147483647:
        start = 0
    size = integer(q.get("limit"), default)
    return start, min(100, size if size > 0 else default)


def page(items, start, total):
    end = start + len(items)
    return {"items": items, "total": min(total, 2147483647), "nextCursor": str(end) if items and end < total else None}


def read_cursor(raw):
    if not isinstance(raw, str) or not raw.startswith("{"):
        return {}
    try:
        anchor = json.loads(raw)
    except (ValueError, RecursionError):
        return {}
    if not isinstance(anchor.get("id"), str) or not anchor["id"]:
        return {}
    if anchor.get("at") is not None and not isinstance(anchor["at"], str):
        return {}
    unread = anchor.get("unread")
    if unread is not None and (type(unread) is not int or not -(2**31) <= unread < 2**31):
        return {}
    return anchor


def after(sort, anchor):
    if not anchor:
        return None
    key, direction = sort[0]
    last, at, unread = anchor["id"], anchor.get("at"), anchor.get("unread")
    if key == "userId":
        return {"userId": {"$gt": last}}
    if not at:
        return None
    op = "$gt" if direction == 1 else "$lt"
    if key != "unread":
        tie = "$lt" if key == "sentAtIso" else "$gt"
        return {"$or": [{key: {op: at}}, {key: at, "id": {tie: last}}]}
    rows = [{"unread": unread, "dateIso": {"$lt": at}}, {"unread": unread, "dateIso": at, "id": {"$gt": last}}]
    if unread is not None:
        rows.append({"unread": {op: unread}})
        if direction == -1:
            rows.append({"unread": None})
    elif direction == 1:
        rows.append({"unread": {"$ne": None}})
    return {"$or": rows}


async def fetch(rows, query, sort, offset, limit, anchor, projection=None):
    boundary = after(sort, anchor)
    window = {"$and": [query, boundary]} if boundary else query
    items = await rows.find(window, projection).sort(sort).skip(offset).limit(limit + bool(boundary)).to_list()
    partial = not boundary and len(items) < limit and (items or offset == 0)
    total = offset + len(items) if partial else await rows.count_documents(query)
    more = len(items) > limit if boundary else items and offset + len(items) < total
    if len(items) > limit:
        items.pop()
    cursor = None
    if more:
        last, key = items[-1], sort[0][0]
        result = {"id": last["userId"] if key == "userId" else last["id"]}
        if key != "userId":
            at = last.get("sentAtIso" if key == "sentAtIso" else "dateIso")
            if key != "sentAtIso" and not at:
                return items, total, None if boundary else str(offset + len(items))
            if at:
                result["at"] = at
            if key != "sentAtIso" and last.get("unread") is not None:
                result["unread"] = last["unread"]
        cursor = json.dumps(result, separators=(",", ":"), ensure_ascii=False)
    return items, total, cursor


async def require(database, user, chat_id, history=False):
    viewer, records, _, _ = await resolve_room(database, user, chat_id, history)
    return viewer, records


def is_support_case(row):
    return (text(row, "channelType").lower() == "supportcase" or row.get("supportCase") is not None
            or text(row, "id").startswith("c-support-admin-"))


def support_case_view(row):
    if not is_support_case(row):
        return None
    record = row.get("supportCase")
    record = record if isinstance(record, dict) else {}
    status = text(record, "status").lower()
    assignee = record.get("assignee")
    return {
        "status": status if status in ("warned", "picked", "solved", "blocked") else "pending",
        "assignee": strings(assignee, "userId name initials")
        if isinstance(assignee, dict) and text(assignee, "userId") else None,
        "updatedAtIso": text(record, "updatedAtIso"),
    }


def can_view_copy(row, user):
    if ((is_support_case(row) and (user.get("admin") or is_chat_admin(user)))
            or (text(row, "channelType") == "appSupport" and user.get("admin"))):
        return text(user, "workspaceGroupId") == text(row, "supportBaseGroupId")
    return user["userId"] in profile_strings(row.get("memberIds"))


async def resolve_room(database, user, chat_id, history=False, missing_status=404):
    chat_id = chat_id.strip()
    if not chat_id:
        raise HTTPException(missing_status)
    parent = text(user, "accountUserId")
    if parent and parent != user.get("userId"):
        room = await database.chats.find_one({"ownerUserId": parent, "id": chat_id, "channelType": "contact"})
        if room and room.get("channelType") == "contact":
            user = await database.users.find_one({"userId": parent})
            if not user or user.get("userId") != parent:
                raise HTTPException(401)
    uid = user.get("userId")
    if not uid:
        raise HTTPException(401)
    records = await database.chats.find({"id": chat_id, "archivedAtIso": None}).to_list()
    viewer = next((r for r in records if r.get("ownerUserId") == uid), None)
    if not viewer:
        viewer = next((r for r in records if can_view_copy(r, user)), None)
    if not viewer and history:
        archived = await database.chats.find_one({"id": chat_id, "ownerUserId": uid, "archivedAtIso": {"$ne": None}})
        if archived and archived.get("ownerUserId") == uid and message_instant(text(archived, "archivedAtIso")):
            return dict(archived, memberIds=[]), [], None, user
    if not viewer:
        raise HTTPException(missing_status)
    peers = None
    ids = viewer.get("memberIds") or []
    if viewer.get("channelType") == "contact" and not viewer.get("contactGroup") and len(ids) == 2:
        try:
            peers = await profiles(database, ids, access_fields)
        except PyMongoError:
            raise HTTPException(503)
        a, b = ids
        if b in blocked_ids(peers.get(a, {})) or a in blocked_ids(peers.get(b, {})):
            raise HTTPException(missing_status)
    return viewer, records, peers, user


async def profiles(database, ids, fields=profile_fields):
    if not ids:
        return {}
    return {u["userId"]: u async for u in database.users.find({"userId": {"$in": list(set(ids))}}, fields)}


def avatar(user):
    return {"id": user["userId"], **strings(user, "initials gender")}


def member(u):
    uid = text(u, "userId")
    name = text(u, "name") or uid
    return {
        "id": uid,
        "name": name,
        "initials": text(u, "initials") or "".join(word[0].upper() for word in name.split()[:2]),
        "gender": "woman" if text(u, "gender").lower() == "woman" else "man",
        "imageUrl": next(iter(profile_strings(u.get("images"))), None),
        "status": "accepted",
    }


def room_profiles(row):
    ids = profile_strings(row.get("memberIds"))
    for key in ("lastSenderId", "lastSubjectUserId"):
        if uid := text(row, key):
            ids.append(uid)
    return ids


def visibility(people, viewer, row):
    excluded = set(blocked_ids(viewer))
    members = profile_strings(row.get("memberIds"))

    def hidden(uid):
        return uid in excluded or viewer["userId"] in blocked_ids(people.get(uid, {}))

    def shared(uid):
        return uid in members and viewer["userId"] in members

    def notice(action, subject):
        if not subject:
            return action
        person = people.get(subject, {})
        name = text(person, "name")
        if not name or text(person, "status").lower() == "d" or text(person, "profileStatus").lower() == "deleted" or (not shared(subject) and hidden(subject)):
            name = "A member"
        return name + " " + action

    return members, hidden, shared, notice


def chat(row, people, viewer, extended=False):
    members, hidden, _, notice = visibility(people, viewer, row)
    ids = [uid for uid in members if not hidden(uid)]
    summary = strings(row, "id avatar title lastMessage lastSenderId")
    summary["lastMessage"] = notice(summary["lastMessage"], text(row, "lastSubjectUserId"))
    if hidden(summary["lastSenderId"]):
        summary["lastSenderId"] = ""
    if row.get("channelType") == "contact" and len(ids) != len(members):
        summary["title"] = summary["avatar"] = ""
    inviter = row.get("invitedByUserId")
    return {
        **({"contactGroup": True} if row.get("contactGroup") else {}),
        **({"invitedByUserId": inviter} if inviter and row.get("ownerUserId") == viewer["userId"] and inviter != viewer["userId"] and inviter in ids else {}),
        **({**strings(row, "eventId subEventId groupId"), "caseOfferId": row.get("caseOfferId") or None,
            "metrics": None, "navigationContext": None} if extended else {}),
        **summary,
        "memberIds": ids,
        "members": [member(people[k]) for k in ids if k in people],
        **{
            k: row.get(k) or None
            for k in ("dateIso", "contextStartAtIso", "contextEndAtIso", "channelType", "ownerId", "ownerStatus")
        },
        "distanceKm": row.get("distanceKm"),
        "distanceMetersExact": row.get("distanceMetersExact"),
        "supportCase": support_case_view(row),
        "unread": max(0, row.get("unread") or 0),
        "revision": max(1, row.get("revision") or 0),
    }


def is_chat_admin(user):
    return (
        text(user, "hostTier").lower() == "admin"
        or text(user, "statusText").lower() == "admin workspace"
        or user["userId"] in ("admin-demo-ava", "admin-demo-noel")
    )


def message_instant(value):
    # The fractional digits disambiguate edits inside the same microsecond.
    return chat_date(value, require_zone=True)


def page_instants(dates):
    return {op: parsed[0].isoformat(timespec="milliseconds") for op, value in dates.items()
            if (parsed := chat_date(value, require_zone=False))}


async def support_cases(rows, user, q, instants, order, start, size):
    if not is_chat_admin(user):
        raise HTTPException(403)
    match = {
        "channelType": {"$in": ["appSupport", "supportCase"]},
        "supportBaseGroupId": user.get("workspaceGroupId"),
        "supportCase.status": {"$exists": True},
        "id": {"$type": "string", "$ne": ""},
    }
    # Select the viewer's copy before filtering. Another copy can have a different status.
    pipeline = [
        {"$match": match},
        {"$addFields": {"_viewer": {"$eq": ["$ownerUserId", {"$literal": user["userId"]}]}}},
        {"$sort": {"_viewer": -1, "dateIso": -1, "_id": 1}},
        {"$group": {"_id": "$id", "selected": {"$first": "$$ROOT"}}},
        {"$replaceRoot": {"newRoot": "$selected"}},
    ]
    bounds = {op: iso.removesuffix("+00:00").removesuffix(".000") + "Z" for op, iso in instants.items()}
    selected = {"dateIso": bounds} if bounds else {}
    status = text(q, "supportCaseFilter").lower()
    if status in ("pending", "warned", "picked", "solved", "blocked"):
        selected["supportCase.status"] = status
    if selected:
        pipeline.append({"$match": selected})
    pipeline.append(
        {
            "$facet": {
                "metadata": [{"$count": "total"}],
                "items": [{"$sort": dict(order)}, {"$skip": start}, {"$limit": size}],
            }
        }
    )
    result = await anext(await rows.aggregate(pipeline), None)
    if result is None:
        return [], 0
    return result["items"], result["metadata"][0]["total"] if result["metadata"] else 0


async def listing(database, user, q, simple=False):
    if simple:
        q = {"limit": "100"}
    admin, _ = page_flags(q)
    start, size = bounds(q)
    context = text(q, "contextFilter")
    query = {"ownerUserId": text(user, "userId"), "archivedAtIso": None}
    channels = []
    for key in context.split(","):
        if key == "contacts":
            channels.append("contact")
        elif key in ("appSupport", "service"):
            channels.extend(("appSupport", "supportCase"))
    if channels:
        query["channelType"] = channels[0] if len(channels) == 1 else {"$in": channels}
    date = {op: text(q, k) for op, k in [("$gte", "rangeStartIso"), ("$lte", "rangeEndIso")] if text(q, k)}
    if date:
        query["dateIso"] = date
    direction = 1 if text(q, "sortDirection").lower() == "asc" else -1
    relevance = text(q, "sort").lower() == "relevance" or text(q, "secondaryFilter").lower() == "relevant"
    order = [("unread", direction), ("dateIso", -1)] if relevance else [("dateIso", direction)]
    order.append(("id", 1))
    counters = menu(user)
    instants = page_instants(date)
    epoch = "1970-01-01T00:00:00.000+00:00"
    if not query["ownerUserId"] or (len(instants) == 2 and epoch not in instants.values() and instants["$gte"] > instants["$lte"]):
        return {**page([], start, 0), "chats": counters["chats"], "chatCounters": counters["chat"]}
    admin_page = context == "service" and admin
    if admin_page:
        rows, total = await support_cases(database.chats, user, q, instants, order, start, size)
    else:
        rows, total, cursor = await fetch(database.chats, query, order, start, size, read_cursor(q.get("cursor")))
    people = await profiles(database, {k for r in rows for k in room_profiles(r)}, access_fields)
    result = page([chat(r, people, user) for r in rows], start, total)
    if not admin_page:
        result["nextCursor"] = cursor
    return {**result, "chats": counters["chats"], "chatCounters": counters["chat"]}


async def view(req):
    try:
        return await read_chat(req)
    except PyMongoError as error:
        raise HTTPException(503) from error


async def read_chat(req):
    user, database, q = await identify(req), db(req), req.query_params
    if "userId" not in q:
        raise HTTPException(400)
    chat_id = req.path_params.get("chat_id")
    if not chat_id:
        simple = req.url.path.endswith("/chats")
        result = await listing(database, user, q, simple)
        return JSONResponse(result["items"] if simple else result)
    if not req.url.path.endswith(("/members/page", "/header-sync")):
        return await chat_by_id(database, user, chat_id)
    members = req.url.path.endswith("/members/page")
    if members:
        _, pending = page_flags(q)
        start, size = bounds(q)
    else:
        known = known_revision(q.get("knownRevision"))
        if not chat_id.strip():
            raise HTTPException(400)
    row, _, peers, user = await resolve_room(database, user, chat_id)
    if members:
        ids = list(dict.fromkeys(profile_strings(row.get("memberIds"))))
        if not ids or pending:
            return JSONResponse(page([], start, 0))
        rows, total, cursor = await fetch(
            database.users,
            {"userId": {"$in": ids, "$nin": blocked_ids(user)}, "blockedUserIds": {"$ne": user["userId"]}},
            [("userId", 1)],
            start,
            size,
            read_cursor(q.get("cursor")),
            profile_fields,
        )
        return JSONResponse({"items": [member(u) for u in rows], "total": min(total, 2147483647), "nextCursor": cursor})
    if row.get("ownerUserId") != user["userId"]:
        raise HTTPException(404)
    subjects = peers or {}
    if peers is None and (subject := text(row, "lastSubjectUserId")):
        subjects = await profiles(database, [subject], access_fields)
    c, counters = chat(row, subjects, user), menu(user)
    sender = text(row, "lastSenderId")
    c["lastSenderId"] = sender or None
    if peers is None and sender and sender != user["userId"]:
        match = {"userId": sender, "blockedUserIds": {"$ne": user["userId"]}}
        if sender in blocked_ids(user) or await database.users.find_one(match, {"_id": 1}) is None:
            c["lastSenderId"] = None
    keys = "revision ownerStatus unread lastMessage lastSenderId dateIso contextStartAtIso contextEndAtIso".split()
    return JSONResponse(
        {
            **{k: c[k] for k in keys},
            "changed": known != c["revision"],
            "chats": counters["chats"],
            "chatCounters": counters["chat"],
        }
    )


async def chat_by_id(database, user, chat_id):
    row, _, peers, user = await resolve_room(database, user, chat_id)
    if peers is None:
        peers = await profiles(database, room_profiles(row), access_fields)
    return JSONResponse(chat(row, peers, user))


def contact_card(user):
    images = user.get("images")
    return {
        "id": user["userId"], "name": text(user, "name") or "Contact",
        **strings(user, "initials city"),
        "avatarUrl": images[0] if isinstance(images, list) and images and isinstance(images[0], str) else "",
    }


async def blocked_page(req):
    ids = blocked_ids(await identify(req))
    page_flags(req.query_params)
    start, size = bounds(req.query_params)
    selected = ids[start:start + size]
    try:
        people = await profiles(db(req), selected, {**profile_fields, "city": 1})
    except PyMongoError as error:
        raise HTTPException(503) from error
    items = [contact_card(people[uid]) if uid in people else {"id": uid} for uid in selected]
    return JSONResponse(page(items, start, len(ids)))


def visible_request(row, uid, instant):
    if row.get("status") == "archived":
        return False
    if not row.get("eventId"):
        return True
    if row.get("rightUserId") != uid or row.get("status") != "pending":
        return False
    try:
        return not row.get("expiresAtIso") or datetime.fromisoformat(row["expiresAtIso"]) > instant
    except (ValueError, TypeError):
        return False


async def access_snapshot(req):
    owner = await identify(req)
    uid = text(owner, "userId")
    if not uid or uid == "anonymousUser":
        raise HTTPException(401)
    database = db(req)
    room = target = group = None
    try:
        if req.method == "PUT":
            target = req.path_params["user_id"].strip()
            group, pending, hidden = await change_access(req, uid, target, await body(req))
            if hidden is not None:
                owner["blockedUserIds"] = hidden
            if pending is not None:
                owner["contactRequestsPending"] = pending
        instant = datetime.now(timezone.utc)
        query = {"$or": [{"leftUserId": uid}, {"rightUserId": uid}]}
        rows = [r async for r in database.chatAccess.find(query) if visible_request(r, uid, instant)]
        peers = [r.get("rightUserId") if r.get("leftUserId") == uid else r.get("leftUserId") for r in rows]
        users = await profiles(database, peers, access_fields)
    except PyMongoError as error:
        raise HTTPException(503) from error
    users[uid] = owner
    hidden = blocked_ids(owner)
    excluded = set(hidden)
    records = []
    for row, peer_id in zip(rows, peers):
        peer = users.get(peer_id)
        if not available(owner, peer, excluded):
            continue
        if not row.get("eventId") and peer_id == target and (row.get("groupChatId") or "") == group:
            pending = row.get("status") == "pending" and row.get("requestedBy") == uid
            try:
                if pending or (group and row.get("status") == "approved"):
                    room = await database.chats.find_one({
                        "id": invitation_id(row), "ownerUserId": uid, "archivedAtIso": None,
                    })
                elif row.get("status") == "approved":
                    room = await direct_chat(database, uid, target)
            except PyMongoError as error:
                raise HTTPException(503) from error
        created = text(row, "requestedAtIso")
        records.append({
            "id": str(row["_id"]), **strings(row, "requestedBy status requestedAtIso"),
            "version": row.get("version"), "decidedAtIso": row.get("decidedAtIso"),
            **{k: row[k] for k in ("eventId", "message", "groupChatId") if row.get(k)},
            "contact": {
                **contact_card(peer), "userId": peer_id, "headline": "", "methods": [],
                "gender": "woman" if text(peer, "gender") == "woman" else "man",
                "createdAtIso": created, "updatedAtIso": row.get("decidedAtIso") or created,
            },
        })
    records.sort(key=lambda r: r["requestedAtIso"], reverse=True)
    return JSONResponse({
        "records": records, "contacts": [], "blockedCount": len(hidden),
        **({"chat": chat(room, users, owner, extended=True)} if room else {}),
        "pendingCount": max(0, owner.get("contactRequestsPending") or 0),
    })


async def approved_pair(database, members):
    (a, b), key = ordered_pair(members)
    permission = await database.chatAccess.find_one({"_id": key, "status": "approved"}, {"version": 1})
    if not permission:
        raise HTTPException(403)
    return [a, b], permission.get("version")


async def direct_chat(database, actor, target):
    pair = [actor, target]
    rows = await database.chats.find({
        "channelType": "contact", "contactGroup": {"$ne": True}, "archivedAtIso": None,
        "ownerUserId": {"$in": pair}, "memberIds": {"$all": pair, "$size": 2},
    }).to_list()
    shared = {row["id"] for row in rows if row["ownerUserId"] == target}
    return next((row for row in rows if row["ownerUserId"] == actor and row["id"] in shared), None)


async def contact(req):
    user = await identify(req)
    actor = text(user, "accountUserId") or text(user, "userId")
    if not actor:
        raise HTTPException(401)
    target = text(await body(req), "targetUserId")
    if not target or target == actor:
        raise HTTPException(400)
    try:
        return await open_contact(db(req), actor, target)
    except PyMongoError as error:
        raise HTTPException(503) from error


def chat_initials(person, name):
    if initials := text(person, "initials"):
        return initials
    words = name.split()
    if not words:
        return "CH"
    return (words[0][:2] if len(words) == 1 else words[0][0] + words[-1][0]).upper()


async def open_contact(database, actor, target):
    ids, version = await approved_pair(database, [actor, target])
    users = await profiles(database, ids, access_fields)
    if not available(users.get(actor), users.get(target)) or not available(users[target], users[actor]):
        raise HTTPException(404)
    current = await direct_chat(database, actor, target)
    if current:
        return await chat_by_id(database, {"userId": actor}, current["id"])
    cid = request_room_id(ids, version)
    ts = now()
    # Initialize missing copies only. Reopening must preserve both unread counts.
    for index, owner in enumerate(ids):
        peer = ids[1 - index]
        person = users[peer]
        name = text(person, "name")
        avatar = chat_initials(person, name or peer)
        key = owner_key(owner, cid)
        update = {
            "$setOnInsert": dict(
                id=cid,
                ownerUserId=owner,
                channelType="contact",
                memberIds=ids,
                title=name,
                avatar=avatar,
                lastMessage="",
                lastSenderId="",
                unread=0,
                revision=1,
                dateIso=ts,
            )
        }
        await database.chats.update_one(key, update, upsert=True)
    return await chat_by_id(database, {"userId": actor}, cid)


async def leave_chat(req):
    return JSONResponse(await leave(db(req), await identify(req), req.path_params["id"]))


routes = [
    Route("/activities/chats/{id}/leave", leave_chat, methods=["POST"]),
    Route("/navigator/chat-access", access_snapshot),
    Route("/navigator/chat-access/{user_id}", access_snapshot, methods=["PUT"]),
    Route("/navigator/contacts/blocked", blocked_page),
    Route("/activities/chats/contact", contact, methods=["POST"]),
] + [
    Route("/activities/chats" + path, view)
    for path in ("", "/page", "/by-id/{chat_id}", "/{chat_id}/members/page", "/{chat_id}/header-sync")
]
