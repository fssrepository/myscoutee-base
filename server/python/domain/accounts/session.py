import base64
import hashlib
import os
import re
from datetime import datetime, timezone

from base.common.bootstrap import db, is_demo, text
from base.domain.localization.bundle import message
from base.domain.media.session import issue
from pymongo import ReturnDocument
from pymongo.errors import DuplicateKeyError
from starlette.exceptions import HTTPException
from starlette.responses import JSONResponse
from starlette.routing import Route

from .identity import issue_session, proof
from .profile import profile

limit = int(os.getenv("AUTH_MAX_ACTIVE_SESSIONS", "-1"))
opaque = re.compile(r"[A-Za-z0-9._:-]{1,128}")
if limit != -1 and limit < 1:
    raise ValueError("Invalid AUTH_MAX_ACTIVE_SESSIONS")


def now():
    return datetime.now(timezone.utc).isoformat(timespec="milliseconds").replace("+00:00", "Z")


def session_id(req):
    return (
        req.headers.get("x-app-session-id")
        or (req.query_params.get("sessionId", "") if req.scope["type"] == "websocket" else "")
    ).strip()


async def body(req, *, allow_null=False):
    try:
        data = await req.json()
    except ValueError:
        raise HTTPException(400)
    if allow_null and data is None:
        return {}
    if not isinstance(data, dict):
        raise HTTPException(400)
    return data


def digest(s):
    return hashlib.sha256(s.encode()).hexdigest()


def decode(s):
    return base64.urlsafe_b64decode(s + "=" * (-len(s) % 4)).decode()


async def identify(req, login=False):
    if not login and "delegated" in req.scope.get("state", {}):
        return req.state.delegated
    database = db(req)
    sid = session_id(req)
    auth = req.headers.get("authorization", "")
    ws = req.scope["type"] == "websocket"
    member = (
        os.getenv("MEMBER_USER", "").strip().lower()
        if os.getenv("SPRING_PROFILES_ACTIVE") == "dev" and os.getenv("FIREBASE_ENABLED", "false").lower() == "false"
        else ""
    )
    user = None
    if is_demo(req):
        if auth.lower().startswith("bearer ") or ws and "token" in req.query_params:
            raise HTTPException(401)
        uid = (req.headers.get("x-demo-user-id") or (req.query_params.get("userId", "") if ws else "")).strip()
        if not uid:
            raise HTTPException(401)
        if not login:
            state = await database.userSessionStates.find_one({"_id": uid}, {"activeSessions.sessionId": 1})
            if state and not any(s.get("sessionId") == sid for s in state["activeSessions"]):
                raise HTTPException(401)
    elif member and not auth and not login and not (ws and "token" in req.query_params):
        user = await database.users.find_one({"email": member})
        if not user:
            raise HTTPException(401)
        uid = user["userId"]
        state = await database.userSessionStates.find_one({"_id": uid}, {"activeSessions.sessionId": 1})
        if state and not any(s.get("sessionId") == sid for s in state["activeSessions"]):
            raise HTTPException(401)
    else:
        if login:
            raise HTTPException(401)
        token = (
            auth[7:].strip() if auth.lower().startswith("bearer ") else req.query_params.get("token", "") if ws else ""
        )
        if len(token) > 1024:
            raise HTTPException(401)
        try:
            a, b, nonce = token.split(".")
            uid, ident = decode(a), decode(b)
        except ValueError:
            raise HTTPException(401)
        if not re.fullmatch("[a-f0-9]{64}", nonce) or sid and sid != ident:
            raise HTTPException(401)
        match = {
            "sessionId": ident,
            "accessTokenHash": digest(token),
            "accessTokenExpiresAt": {"$gt": datetime.now(timezone.utc)},
        }
        if not await database.userSessionStates.find_one(
            {"_id": uid, "activeSessions": {"$elemMatch": match}}, {"_id": 1}
        ):
            raise HTTPException(401)
        sid = ident
    user = user or await database.users.find_one({"userId": uid})
    if not user:
        raise HTTPException(401)
    settings = await req.app.state.catalogs[database].settings()
    email = text(user, "email").lower()
    user["admin"] = bool(email and settings.get("adminAccessEnabled") and email in settings.get("adminEmails", []))
    user["operator"] = user.get("operator") is True or bool(
        not is_demo(req) and email and email == os.getenv("OPERATOR_USER", "").lower()
    )
    user["sessionId"] = sid
    return user


def client(agent):
    ua = agent.lower()
    browser = next(
        (
            name
            for token, name in (
                ("edg/", "Edge"),
                ("firefox/", "Firefox"),
                ("chrome/", "Chrome"),
                ("crios/", "Chrome"),
                ("safari/", "Safari"),
            )
            if token in ua
        ),
        "Browser",
    )
    system = next(
        (
            name
            for token, name in (
                ("android", "Android"),
                ("iphone", "iOS"),
                ("ipad", "iOS"),
                ("windows", "Windows"),
                ("mac os", "macOS"),
                ("macintosh", "macOS"),
                ("linux", "Linux"),
            )
            if token in ua
        ),
        "unknown OS",
    )
    device = "mobile" if any(k in ua for k in ("mobile", "android", "iphone")) else "desktop"
    return {
        "browser": browser,
        "operatingSystem": system,
        "deviceType": device,
        "clientLabel": f"{browser} on {system} {device}",
        "userAgentHash": digest(agent),
    }


async def login(req):
    data = await body(req)
    sid, attempt = session_id(req), text(data, "attemptId")
    if not opaque.fullmatch(sid) or not opaque.fullmatch(attempt):
        raise HTTPException(400)
    real = await proof(req, data)
    user = real[0] if real else await identify(req, login=True)
    uid = user["userId"]
    database = db(req)
    states, audits = database.userSessionStates, database.userLoginAudits
    audit = await audits.find_one({"attemptId": attempt})
    key, ts = {"_id": uid}, now()
    existing = audit is not None
    if not audit:
        agent = client(req.headers.get("user-agent", ""))
        provider = text(data, "provider").lower()
        if provider not in ("demo", "google", "facebook", "email", "firebase"):
            provider = "unknown"
        if real:
            provider = real[1]
        entry = {
            "sessionId": sid,
            "clientLabel": agent["clientLabel"],
            "provider": provider,
            "createdAtIso": ts,
            "lastSeenAtIso": ts,
            "emailVerified": real[2] if real else False,
        }
        try:
            await states.update_one(
                key,
                {"$setOnInsert": {"userId": uid, "activeSessions": [], "createdDate": ts, "updatedDate": ts}},
                upsert=True,
            )
        except DuplicateKeyError:
            pass
        match = {**key, "activeSessions.sessionId": {"$ne": sid}}
        if limit > 0:
            match[f"activeSessions.{limit - 1}"] = {"$exists": False}
        state = await states.find_one_and_update(
            match,
            {"$push": {"activeSessions": entry}, "$set": {"updatedDate": ts}},
            return_document=ReturnDocument.AFTER,
        )
        if not state:
            state = await states.find_one_and_update(
                {**key, "activeSessions.sessionId": sid},
                {"$set": {"activeSessions.$.lastSeenAtIso": ts, "updatedDate": ts}},
                return_document=ReturnDocument.AFTER,
            )
            existing = state is not None
        audit = {
            **agent,
            "userId": uid,
            "sessionId": sid,
            "attemptId": attempt,
            "provider": provider,
            "outcome": "ACCEPTED" if state else "BLOCKED_LIMIT",
            "attemptedAtIso": ts,
            "sourceAddress": req.client.host if req.client else "",
        }
        try:
            await audits.insert_one(audit)
        except DuplicateKeyError:
            audit = await audits.find_one({"attemptId": attempt})
    else:
        state = None
    if not audit or audit["userId"] != uid or audit["sessionId"] != sid:
        raise HTTPException(409)
    state = state or await states.find_one(key) or {}
    accepted = audit["outcome"] == "ACCEPTED"
    return JSONResponse(
        {
            "accepted": accepted,
            "existingSession": existing,
            "outcome": audit["outcome"],
            "activeSessionCount": len(state.get("activeSessions", [])),
            "maxActiveSessions": limit,
            "message": None if accepted else await message(req, "account.login.session.limit"),
            "session": await issue_session(states, user, sid, real[2]) if accepted and real else None,
        },
        200 if accepted else 409,
        headers={"Pragma": "no-cache"},
    )


async def logout(req):
    user = await identify(req)
    await db(req).userSessionStates.update_one(
        {"_id": user["userId"]},
        {"$pull": {"activeSessions": {"sessionId": user["sessionId"]}}, "$set": {"updatedDate": now()}},
    )
    return JSONResponse({"submitted": True, "message": None})


async def me(req):
    user = await identify(req)
    view = profile(user)
    response = JSONResponse(view)
    await issue(req, user, response)
    return response


routes = [
    Route("/auth/session/login", login, methods=["POST"]),
    Route("/auth/me/logout", logout, methods=["POST"]),
    Route("/auth/me", me),
]
