import base64
from datetime import datetime, timezone

from base.common.bootstrap import db, integer, name_uuid, strings, text
from base.domain.accounts.profile import menu
from base.domain.accounts.session import body, identify, now
from pymongo import ReturnDocument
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


def bounds(q, default=10):
    try:
        start = max(0, int(q.get("cursor") or 0))
    except ValueError:
        start = 0
    size = integer(q.get("limit"), default)
    return start, min(100, size if size > 0 else default)


def page(items, start, total):
    end = start + len(items)
    return {"items": items, "total": total, "nextCursor": str(end) if items and end < total else None}


async def fetch(rows, query, sort, offset, limit, projection=None):
    items = await rows.find(query, projection).sort(sort).skip(offset).limit(limit).to_list()
    total = offset + len(items) if len(items) < limit and (items or offset == 0) else await rows.count_documents(query)
    return items, total


async def require(database, user, chat_id):
    uid = user["userId"]
    records = await database.chats.find({"id": chat_id}).to_list()
    viewer = next((r for r in records if r.get("ownerUserId") == uid), None)
    if not viewer:
        viewer = next(
            (
                r
                for r in records
                if uid in r.get("memberIds", [])
                or (
                    user["admin"]
                    and r.get("channelType") in ("appSupport", "supportCase")
                    and user.get("workspaceGroupId") == r.get("supportBaseGroupId")
                )
            ),
            None,
        )
    if not viewer:
        raise HTTPException(404)
    return viewer, records


async def profiles(database, ids):
    if not ids:
        return {}
    return {u["userId"]: u async for u in database.users.find({"userId": {"$in": list(ids)}}, profile_fields)}


def avatar(user):
    return {"id": user["userId"], **strings(user, "initials gender")}


def member(u):
    return {
        **avatar(u),
        "name": text(u, "name"),
        "imageUrl": next(iter(u.get("images") or []), ""),
        "status": "accepted",
    }


def chat(row, people):
    ids = row.get("memberIds") or []
    return {
        **strings(row, "id avatar title lastMessage lastSenderId"),
        "memberIds": ids,
        "members": [member(people[k]) for k in ids if k in people],
        **{
            k: row.get(k) or None
            for k in ("dateIso", "contextStartAtIso", "contextEndAtIso", "channelType", "ownerId", "ownerStatus")
        },
        "distanceKm": row.get("distanceKm"),
        "distanceMetersExact": row.get("distanceMetersExact"),
        "supportCase": row.get("supportCase"),
        "unread": max(0, row.get("unread") or 0),
        "revision": max(1, row.get("revision") or 0),
    }


def is_chat_admin(user):
    return (
        text(user, "hostTier").lower() == "admin"
        or text(user, "statusText").lower() == "admin workspace"
        or user["userId"] in ("admin-demo-ava", "admin-demo-noel")
    )


async def support_cases(rows, user, q, dates, order, start, size):
    instants = {}
    for op, value in dates.items():
        try:
            dt = datetime.fromisoformat(value)
            if dt.tzinfo is not None:
                instants[op] = dt.astimezone(timezone.utc).isoformat(timespec="milliseconds")
        except (ValueError, OverflowError):
            continue
    if "$gte" in instants and "$lte" in instants and instants["$gte"] > instants["$lte"]:
        return [], 0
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
    result = await (await rows.aggregate(pipeline)).next()
    return result["items"], result["metadata"][0]["total"] if result["metadata"] else 0


async def listing(database, user, q, simple=False):
    start, size = (0, 100) if simple else bounds(q)
    context = text(q, "contextFilter")
    query = {"ownerUserId": user["userId"]}
    if context == "contacts":
        query["channelType"] = "contact"
    if context in ("appSupport", "service"):
        query["channelType"] = {"$in": ["appSupport", "supportCase"]}
    date = {op: text(q, k) for op, k in [("$gte", "rangeStartIso"), ("$lte", "rangeEndIso")] if text(q, k)}
    if date:
        query["dateIso"] = date
    direction = 1 if text(q, "sortDirection").lower() == "asc" else -1
    relevance = text(q, "sort").lower() == "relevance" or text(q, "secondaryFilter").lower() == "relevant"
    order = [("unread", direction), ("dateIso", -1)] if relevance else [("dateIso", direction)]
    order.append(("id", 1))
    if not simple and context == "service" and text(q, "adminServiceOnly").lower() == "true":
        rows, total = await support_cases(database.chats, user, q, date, order, start, size)
    else:
        rows, total = await fetch(database.chats, query, order, start, size)
    people = await profiles(database, {k for r in rows for k in r.get("memberIds") or []})
    result = page([chat(r, people) for r in rows], start, total)
    counters = menu(user)
    return {**result, "chats": counters["chats"], "chatCounters": counters["chat"]}


async def view(req):
    user, database, q = await identify(req), db(req), req.query_params
    if "userId" not in q:
        raise HTTPException(400)
    chat_id = req.path_params.get("chat_id")
    if not chat_id:
        simple = req.url.path.endswith("/chats")
        result = await listing(database, user, q, simple)
        return JSONResponse(result["items"] if simple else result)
    row, _ = await require(database, user, chat_id)
    if req.url.path.endswith("/members/page"):
        start, size = bounds(q)
        if q.get("pendingOnly") == "true":
            return JSONResponse(page([], start, 0))
        rows, total = await fetch(
            database.users,
            {"userId": {"$in": row.get("memberIds") or []}},
            [("userId", 1)],
            start,
            size,
            profile_fields,
        )
        return JSONResponse(page([member(u) for u in rows], start, total))
    if req.url.path.endswith("/header-sync"):
        c, counters = chat(row, {}), menu(user)
        known = integer(q.get("knownRevision"), None)
        keys = "revision ownerStatus unread lastMessage lastSenderId dateIso contextStartAtIso contextEndAtIso".split()
        return JSONResponse(
            {
                **{k: c[k] for k in keys},
                "changed": known != c["revision"],
                "chats": counters["chats"],
                "chatCounters": counters["chat"],
            }
        )
    return JSONResponse(chat(row, await profiles(database, row.get("memberIds"))))


async def approved_pair(database, members):
    a, b = sorted(members, key=lambda uid: uid.encode("utf-16-be"))
    key = f"{len(a.encode('utf-16-be')) // 2}:{a}{b}"
    if not await database.contactChatAccess.find_one({"_id": key, "status": "approved"}, {"_id": 1}):
        raise HTTPException(403)
    return [a, b]


async def contact(req):
    user = await identify(req)
    actor = text(user, "accountUserId") or user["userId"]
    target = text(await body(req), "targetUserId")
    if not target or target == actor:
        raise HTTPException(400)
    database = db(req)
    ids = await approved_pair(database, [actor, target])
    fields = {**profile_fields, "deletedAtIso": 1, "workspaceGroupId": 1}
    users = {
        u["userId"]: u
        async for u in database.users.find({"userId": {"$in": ids}}, fields)
        if not text(u, "deletedAtIso") and text(u, "profileStatus").lower() != "deleted"
    }
    if len(users) != 2 or users[actor].get("workspaceGroupId") != users[target].get("workspaceGroupId"):
        raise HTTPException(404)
    cid = "c-contact-" + base64.urlsafe_b64encode("\n".join(ids).encode()).decode().rstrip("=")
    ts = now()
    # Initialize missing copies only. Reopening must preserve both unread counts.
    for owner, peer in ((target, actor), (actor, target)):
        person = users[peer]
        name = text(person, "name")
        words = (name or peer).split()
        avatar = text(person, "initials") or (words[0][:2] if len(words) == 1 else words[0][0] + words[-1][0]).upper()
        key = {"_id": "chat-owner-copy:" + name_uuid(owner + "|" + cid)}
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
        if owner == actor:
            row = await database.chats.find_one_and_update(
                key, update, upsert=True, return_document=ReturnDocument.AFTER
            )
            return JSONResponse(chat(row, users))
        await database.chats.update_one(key, update, upsert=True)


routes = [Route("/activities/chats/contact", contact, methods=["POST"])] + [
    Route("/activities/chats" + path, view)
    for path in ("", "/page", "/by-id/{chat_id}", "/{chat_id}/members/page", "/{chat_id}/header-sync")
]
