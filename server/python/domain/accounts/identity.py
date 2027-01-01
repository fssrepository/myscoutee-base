import asyncio
import base64
import hashlib
import hmac
import json
import os
import re
import secrets
import time
from datetime import datetime, timedelta, timezone
from pathlib import Path
from uuid import uuid4

import jwt
from base.common.bootstrap import db, is_demo, name_uuid, prod, text
from base.domain.platform.credentials import unseal
from pymongo import ReturnDocument
from pymongo.errors import DuplicateKeyError
from starlette.exceptions import HTTPException

keys = jwt.PyJWKClient(
    "https://www.googleapis.com/service_accounts/v1/jwk/securetoken@system.gserviceaccount.com", timeout=5
)


def flag(key, default):
    return os.getenv(key, str(default)).lower() == "true"


async def password(req, email, raw):
    if (
        not flag("OPERATOR_BOOTSTRAP_ALLOW_INSECURE", not prod)
        and req.url.scheme != "https"
        and req.headers.get("x-forwarded-proto", "").split(",")[0].strip().lower() != "https"
    ):
        raise HTTPException(426)
    expected = os.getenv("OPERATOR_BOOTSTRAP_PASSWORD_SHA256", "")
    if (
        email != os.getenv("OPERATOR_USER", "").strip().lower()
        or email != os.getenv("OPERATOR_BOOTSTRAP_EMAIL", "").strip().lower()
        or not re.fullmatch(r"operator-[a-f0-9]{24}@deployment\.invalid", email)
        or not re.fullmatch(r"[a-f0-9]{64}", expected)
    ):
        raise HTTPException(404)
    if not raw.strip():
        raise HTTPException(401)
    redis = req.app.state.redis
    key = "login:bootstrap:" + hashlib.sha256((email + ":" + expected).encode()).hexdigest()
    if int(await redis.get(key) or 0) >= 5:
        raise HTTPException(429)
    if not hmac.compare_digest(hashlib.sha256(raw.encode()).hexdigest(), expected):
        tx = redis.pipeline(transaction=True)
        tx.incr(key)
        tx.expire(key, 60, nx=True)
        attempts, _ = await tx.execute()
        if attempts > 5:
            raise HTTPException(429)
        raise HTTPException(401)
    await redis.delete(key)


def verify(token, config):
    try:
        if config.get("active") is True:
            credentials = json.loads(
                unseal("firebase-authentication-credential", config.get("authenticationCredentialEnvelope"))
            )
            project = text(config, "projectId")
            if credentials.get("project_id") != project:
                raise ValueError()
        elif flag("FIREBASE_ENABLED", prod):
            path = os.getenv(
                "FIREBASE_SERVICE_ACCOUNT_PATH",
                "/run/secrets/firebase-service-account.json" if prod else "../../secrets/firebase-service-account.json",
            )
            project = text(json.loads(Path(path).read_text()), "project_id")
        else:
            raise ValueError()
        if not project or jwt.get_unverified_header(token).get("alg") != "RS256":
            raise ValueError()
        result = jwt.decode(
            token,
            keys.get_signing_key_from_jwt(token).key,
            algorithms=["RS256"],
            audience=project,
            issuer="https://securetoken.google.com/" + project,
            options={"require": ["exp", "iat", "sub", "aud", "iss"], "strict_aud": True},
        )
        if not 1 <= len(result["sub"]) <= 128 or result["iat"] <= 0 or result.get("auth_time", 0) > time.time():
            raise ValueError()
        return result
    except (jwt.PyJWTError, ValueError, OSError, TypeError, AttributeError):
        raise HTTPException(401)


def initials(name):
    parts = re.findall("[a-zA-Z0-9]+", name.split("@")[0])
    return ("U" if not parts else parts[0][:2] if len(parts) == 1 else parts[0][0] + parts[1][0]).upper()


def new_account(uid, email, name, operator):
    def zeros(fields):
        return dict.fromkeys(fields.split(), 0)

    counters = zeros(
        "game chats invitations events hosting cars accommodation supplies tickets contacts feedback adminJobs adminMetrics notifications"
    )
    counters["chat"] = zeros("all event subEvent group service appSupport groupSupport contacts campaign cases")
    counters["chat"]["supportCases"] = zeros("pending warned picked solved blocked all")
    counters["event"] = zeros("all active pending invitations hosting drafts trash watchlist")
    counters["asset"] = zeros("cars accommodation supplies tickets carsPending accommodationPending suppliesPending")
    counters["feedbackCounts"] = zeros("ownEvents pending feedbacked removed")
    row = {
        "syncKey": str(uuid4()),
        "userId": uid,
        "email": email,
        "name": name,
        "initials": initials(name or email),
        "gender": "",
        "status": "A",
        "profileFormVersion": 0,
        "completion": 0,
        "operator": operator,
        "activities": counters,
    }
    if operator:
        row.update(
            name=name or "Operator", profileStatus="public", hostTier="Operator", statusText="Operator workspace"
        )
    else:
        row.update(
            profileStatus="onboarding",
            deletedAtIso=datetime.now(timezone.utc).isoformat(timespec="milliseconds").replace("+00:00", "Z"),
        )
    return row


async def proof(req, data):
    if len(text(data, "provider").encode("utf-16-le")) > 2 * 32:
        raise HTTPException(400)
    password_login = data.get("email") is not None or data.get("password") is not None
    if is_demo(req):
        if password_login:
            raise HTTPException(400)
        return None
    database = db(req)
    fields = {}
    verified = False
    name = ""
    if password_login:
        raw = data.get("password") if data.get("password") is not None else ""
        email = text(data, "email").lower()
        if (
            not isinstance(raw, str)
            or len(raw.encode("utf-16-le")) > 2 * 512
            or len(email.encode("utf-16-le")) > 2 * 254
            or email
            and not re.fullmatch(r"[^\s@]+@[^\s@]+", email)
        ):
            raise HTTPException(400)
        await password(req, email, raw)
        provider = "password"
    else:
        header = req.headers.get("authorization", "")
        if not header.lower().startswith("bearer ") or len(header) > 16384:
            raise HTTPException(401)
        doc = await database.deploymentConfigurations.find_one({"_id": "deployment-configuration"}, {"firebase": 1})
        c = await asyncio.to_thread(verify, header[7:].strip(), (doc or {}).get("firebase") or {})
        email = (text(c, "email") or c["sub"] + "@firebase.local").lower()
        verified = c.get("email_verified") is True
        name = text(c, "name")
        ids = (c.get("firebase") or {}).get("identities") or {}
        for k in ("facebook", "google"):
            vals = ids.get(k + ".com") or []
            if isinstance(vals, list) and vals and isinstance(vals[0], str):
                fields[k + "Id"] = vals[0]
        fields["firebaseUid"] = c["sub"]
        provider = "google" if "googleId" in fields else "facebook" if "facebookId" in fields else "firebase"
    uid = name_uuid(email)
    operator = email in [v.strip().lower() for v in os.getenv("OPERATOR_USER", "").split(",")]
    settings = await req.app.state.catalogs[database].settings()
    admin = settings.get("adminAccessEnabled") and email in (settings.get("adminEmails") or [])
    if not password_login and (operator or admin) and not verified:
        raise HTTPException(401)
    match = [{"email": email}, {"userId": uid}] + [{k: v} for k, v in fields.items()]
    if admin:
        match.append({"userId": email})
    users = database.users
    rows = await users.find({"$or": match}).limit(2).to_list()
    if len(rows) > 1:
        raise HTTPException(401)
    user = rows[0] if rows else None
    if user is None:
        user = {**new_account(uid, email, name, operator), **fields}
        try:
            await users.insert_one(user)
        except DuplicateKeyError:
            user = await users.find_one({"userId": uid, "email": email})
            if not user:
                raise HTTPException(401)
    if password_login:
        fields.update(
            operator=True,
            hostTier="Operator",
            statusText="Operator workspace",
            status="A",
            profileStatus="public",
            name=text(user, "name") or "Operator",
            initials=text(user, "initials") or initials(email),
        )
    else:
        fields["email"] = email
    patch = {k: v for k, v in fields.items() if user.get(k) != v}
    update = {"$set": patch} if patch else {}
    if password_login and user.get("deletedAtIso"):
        update["$unset"] = {"deletedAtIso": ""}
    if update:
        user = await users.find_one_and_update({"_id": user["_id"]}, update, return_document=ReturnDocument.AFTER)
    return user, provider, verified


async def issue_session(states, user, sid, verified):
    uid = user["userId"]

    def encode(v):
        return base64.urlsafe_b64encode(v.encode()).decode().rstrip("=")

    token = encode(uid) + "." + encode(sid) + "." + secrets.token_hex(32)
    expires = datetime.now(timezone.utc) + timedelta(hours=8)
    fields = {
        "activeSessions.$.accessTokenHash": hashlib.sha256(token.encode()).hexdigest(),
        "activeSessions.$.accessTokenExpiresAt": expires,
        "activeSessions.$.emailVerified": verified,
    }
    if not (await states.update_one({"_id": uid, "activeSessions.sessionId": sid}, {"$set": fields})).matched_count:
        raise HTTPException(401)
    name = text(user, "name") or text(user, "email") or uid
    return {
        "sessionId": sid,
        "accessToken": token,
        "expiresAt": expires.isoformat(timespec="milliseconds").replace("+00:00", "Z"),
        "profile": {
            "id": uid,
            "name": name,
            "email": text(user, "email"),
            "initials": text(user, "initials") or name[:1].upper(),
            "imageUrl": next((v for v in user.get("images") or [] if isinstance(v, str) and v.strip()), None),
        },
    }
