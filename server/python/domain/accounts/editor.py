from base.common.bootstrap import db, is_demo, text
from base.domain.access.policy import authorize
from pymongo import ReturnDocument
from pymongo.errors import DuplicateKeyError
from starlette.exceptions import HTTPException
from starlette.responses import JSONResponse, Response
from starlette.routing import Route

from .lifecycle import adjust_pending
from .location import gate, partitions, point
from .profile import profile, status_of
from .session import body, identify, now

codes = {
    "public": "A",
    "onboarding": "A",
    "deleted": "D",
    "blocked": "B",
    "inactive": "I",
    "friends only": "F",
    "host only": "H",
}


async def edit(req, user, uid):
    if not uid or uid != user["userId"]:
        raise HTTPException(403)
    if not is_demo(req):
        await authorize(db(req), "user.profile.edit", uid, uid, uid)


def partition(user, key):
    return (
        key
        or text(user, "partitionKey")
        or (
            "country:hu"
            if any("randomuser.me/" in img for img in user.get("images") or [] if isinstance(img, str))
            else None
        )
    )


async def pending(req, user):
    lat, lon = (req.query_params.get(k, "") for k in ("latitude", "longitude"))
    if not (lat or lon):
        return
    try:
        loc = point({"latitude": float(lat), "longitude": float(lon)})
    except ValueError:
        loc = None
    if not loc:
        raise HTTPException(400)
    await edit(req, user, user["userId"])
    database = db(req)
    parent = text(user, "accountUserId")
    account = await database.users.find_one({"userId": parent}) if parent else user
    if not account:
        raise HTTPException(404)
    key = (await partitions(database, [loc])).get(loc)
    if gate and not key:
        if account.get("locationCoordinates") is not None:
            return
        raise HTTPException(403)
    for target in [account, user] if parent else [user]:
        fields = {
            "locationCoordinates": {"latitude": loc[1], "longitude": loc[0]},
            "partitionKey": partition(target, key),
        }
        await database.users.update_one({"userId": target["userId"]}, {"$set": fields})
        target.update(fields)


def state(user, data):
    requested = text(data, "profileStatus")
    code = codes.get(requested, text(user, "status") or "A")
    previous = text(user, "previousProfileStatus")
    if requested == "deleted":
        previous = text(data, "previousProfileStatus") or status_of(user)
    elif user.get("status") == "D":
        previous = ""
    status = status_of({"status": code, "profileStatus": requested})
    deleted = None
    if status in ("onboarding", "deleted"):
        deleted = (
            text(data, "deletedAtIso") or text(user, "deletedAtIso") or (now() if status == "onboarding" else None)
        )
    return {
        "status": code,
        "profileStatus": status,
        "previousProfileStatus": previous,
        "deletedAtIso": deleted,
        "accountPurgePendingCounterTracked": deleted is not None,
    }


async def changes(database, user, data):
    fields = state(user, data)
    for k in ("name", "city", "initials", "gender", "headline", "about"):
        if k in ("headline", "about") and data.get(k) is None:
            continue
        fields[k] = data[k] if isinstance(data.get(k), str) else ""
    images = data.get("images")
    fields["images"] = (
        [v.strip() for v in images if isinstance(v, str) and v.strip()] if isinstance(images, list) else []
    )
    fields["operator"] = user["operator"]
    email = text(user, "email").lower()
    if email and user.get("workspaceGroupId") is None:
        if await database.users.find_one({"email": email, "userId": {"$ne": user["userId"]}}, {"_id": 1}):
            raise HTTPException(409)
        fields["email"] = email
    raw = data.get("locationCoordinates")
    fields["locationCoordinates"] = key = None
    if raw is not None:
        loc = point(raw) if isinstance(raw, dict) else None
        if not loc:
            raise HTTPException(400)
        key = (await partitions(database, [loc])).get(loc)
        if gate and not key and not (text(user, "partitionKey") and point(user.get("locationCoordinates")) == loc):
            raise HTTPException(403)
        fields["locationCoordinates"] = {"latitude": loc[1], "longitude": loc[0]}
    fields["partitionKey"] = partition(user, key)
    return fields


async def handle(req):
    user = await identify(req)
    if req.method == "GET":
        await pending(req, user)
        view = profile(user)
        overrides = view.pop("counterOverrides")
        return JSONResponse(
            {"profileExt": {"profile": view}, "counterOverrides": overrides}, headers={"Cache-Control": "no-store"}
        )
    data = await body(req)
    if req.url.path.endswith("/profile-ext"):
        data = data.get("profile")
    uid = text(data, "id") if isinstance(data, dict) else ""
    database = db(req)
    if req.method == "PATCH":
        mode = data.get("interfaceMode")
        if not uid or mode not in ("lite", "advanced"):
            raise HTTPException(400)
        await edit(req, user, uid)
        await database.users.update_one({"userId": uid}, {"$set": {"interfaceMode": mode}})
        return Response()
    if not uid:
        return Response()
    await edit(req, user, uid)
    fields = await changes(database, user, data)
    try:
        stored = await database.users.find_one_and_update(
            {"userId": uid}, {"$set": fields}, return_document=ReturnDocument.AFTER
        )
    except DuplicateKeyError:
        raise HTTPException(409)
    if not stored:
        raise HTTPException(404)
    delta = int(fields["accountPurgePendingCounterTracked"]) - int(bool(user.get("accountPurgePendingCounterTracked")))
    if delta:
        await adjust_pending(database, delta, now())
    stored["admin"] = False
    view = profile(stored)
    del view["counterOverrides"]
    return JSONResponse(view)


routes = [
    Route("/auth/me/profile", handle, methods=["PATCH", "POST"]),
    Route("/auth/me/profile-ext", handle, methods=["GET", "POST"]),
]
