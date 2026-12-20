import base64
import hashlib
import re
import secrets
from datetime import datetime, timezone

from base.common.bootstrap import db, is_demo
from starlette.exceptions import HTTPException

name = "myscoutee_media_session"
pattern = re.compile(r"(demo\.)?([a-zA-Z0-9_-]+)\.[0-9a-f]{64}")


def digest(value):
    return hashlib.sha256(value.encode()).hexdigest()


async def issue(req, user, response):
    sid = req.headers.get("x-app-session-id")
    if not sid:
        return
    uid = user["userId"]
    old = req.cookies.get(name, "")
    states = db(req).userSessionStates
    prefix = "demo." if is_demo(req) else ""
    if old and len(old) <= 512 and old.startswith("demo.") == is_demo(req):
        current = {"sessionId": sid, "mediaTokenHash": digest(old)}
        if await states.find_one({"_id": uid, "activeSessions": {"$elemMatch": current}}, {"_id": 1}):
            return
    value = prefix + base64.urlsafe_b64encode(uid.encode()).decode().rstrip("=") + "." + secrets.token_hex(32)
    result = await states.update_one(
        {"_id": uid, "activeSessions.sessionId": sid}, {"$set": {"activeSessions.$.mediaTokenHash": digest(value)}}
    )
    if result.matched_count:
        response.set_cookie(name, value, secure=req.url.scheme == "https", httponly=True, samesite="strict")


async def viewer(req):
    if "media" in req.scope.get("state", {}):
        return req.state.media
    value = req.cookies.get(name, "")
    match = pattern.fullmatch(value)
    if not match or len(value) > 512:
        raise HTTPException(401)
    try:
        uid = base64.urlsafe_b64decode(match[2] + "=" * (-len(match[2]) % 4)).decode()
    except ValueError:
        raise HTTPException(401)
    database = req.app.state.demo if match[1] else req.app.state.real
    criteria = {"mediaTokenHash": digest(value)}
    if not match[1]:
        criteria["accessTokenExpiresAt"] = {"$gt": datetime.now(timezone.utc)}
    if not await database.userSessionStates.find_one(
        {"_id": uid, "activeSessions": {"$elemMatch": criteria}}, {"_id": 1}
    ):
        raise HTTPException(401)
    return await media_profile(req, database, uid)


async def media_profile(req, database, uid):
    user = await database.users.find_one({"userId": uid}, {"userId": 1, "email": 1, "workspaceGroupId": 1})
    if not user:
        raise HTTPException(403)
    cfg = await req.app.state.catalogs[database].settings()
    user["admin"] = cfg.get("adminAccessEnabled") and (user.get("email") or "").lower() in (
        cfg.get("adminEmails") or []
    )
    return database, user
