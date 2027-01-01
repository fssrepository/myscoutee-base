import base64
import hashlib
import os
import re
import secrets
import uuid
from datetime import datetime, timedelta, timezone
from urllib.parse import urlsplit

from base.common.bootstrap import db, is_demo, prod, text
from base.domain.accounts.session import body, identify, now
from pymongo import ReturnDocument
from starlette.exceptions import HTTPException
from starlette.responses import JSONResponse, Response
from starlette.routing import Route

modes = ("blocked", "write", "read", "full")
demo_realm = (
    os.getenv("CONFIG_MCP_DEMO_ENABLED", str(not prod)).lower() == "true"
    and os.getenv("FIREBASE_ENABLED", str(prod)).lower() != "true"
)
scope = "myscoutee:api"
paths = {"integration": "/integrations", "admin-client": "/admin/client-api", "mcp": "/integrations/mcp"}
uuid_pattern = re.compile("[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}")


def realm(req):
    return req.app.state.demo if demo_realm else req.app.state.real


def digest(s):
    return base64.urlsafe_b64encode(hashlib.sha256(s.encode()).digest()).decode().rstrip("=")


def iso(t):
    return t.isoformat(timespec="milliseconds").replace("+00:00", "Z")


def utc():
    return datetime.now(timezone.utc)


def active(user):
    return (
        user
        and not user.get("deletedAtIso")
        and user.get("status") not in ("D", "B", "I")
        and text(user, "profileStatus").lower() not in ("deleted", "inactive", "blocked")
    )


def admin(user):
    return active(user) and (
        text(user, "hostTier").lower() == "admin"
        or text(user, "statusText").lower() == "admin workspace"
        or user["userId"] in ("admin-demo-ava", "admin-demo-noel")
    )


def redirect(url):
    try:
        parts = urlsplit(url)
        return bool(
            parts.hostname
            and parts.username is None
            and not parts.fragment
            and len(url) <= 2048
            and (
                parts.scheme == "https"
                or parts.scheme == "http"
                and parts.hostname in ("localhost", "127.0.0.1", "::1")
            )
        )
    except ValueError:
        return False


async def endpoint(database):
    row = await database.deploymentConfigurations.find_one(
        {"_id": "deployment-configuration"}, {"integration.publicBaseUrl": 1}
    )
    base = (
        (row or {}).get("integration", {}).get("publicBaseUrl")
        or os.getenv("INTEGRATION_PUBLIC_BASE_URL")
        or ("https" if prod else "http") + "://localhost/api/integrations/v1"
    ).rstrip("/")
    if not redirect(base):
        raise HTTPException(503)
    parts = urlsplit(base)
    return base, parts.scheme + "://" + parts.netloc


def mode(user, token=None, mcp=False):
    access = user.get("integrationAccess")
    if access is None:
        access = {}
    if not isinstance(access, dict):
        return "blocked"
    clients = access.get("clients")
    if clients is not None and (not isinstance(clients, dict) or not all(isinstance(v, str) for v in clients.values())):
        return "blocked"
    if access.get("mcp") is not None and not isinstance(access["mcp"], str):
        return "blocked"
    ceiling = text(access, "mcp").lower()
    ceiling = ceiling if ceiling in modes else "blocked"
    if token is None:
        return ceiling
    value = (access.get("clients") or {}).get(token, "write").lower()
    if value not in modes:
        return "blocked"
    return ceiling if mcp and modes.index(ceiling) < modes.index(value) else value


def token_view(t, user):
    return {
        "id": t["_id"],
        "name": t["name"],
        "prefix": t["tokenPrefix"],
        "createdAt": t["createdAtIso"],
        "expiresAt": t["expiresAtIso"],
        "claimedAt": t.get("claimedAtIso") or None,
        "claimedAddress": t.get("claimedAddress") or None,
        "lastUsedAt": t.get("lastUsedAtIso") or None,
        "accessMode": mode(user, t["_id"]),
    }


def connection(t, user):
    return {
        "clientId": t.get("oauthClientId") or t["_id"],
        "manual": not t.get("oauthClientId"),
        "redirectUri": text(t, "redirectUri"),
        "token": token_view(t, user),
    }


def valid():
    return {"revokedAtIso": {"$in": [None, ""]}, "expiresAtIso": {"$gt": now()}}


async def tokens(database, uid):
    return await database.integrationTokens.find({"ownerUserId": uid, **valid()}).sort("createdAtIso", -1).to_list()


async def claim(req, database, value, client, kind):
    client = client.lower()
    if not value.startswith("msc_") or not uuid_pattern.fullmatch(client):
        return None
    hashed = digest(client)
    match = {
        **valid(),
        "scope": kind if kind != "integration" else {"$in": [None, "", kind]},
        "tokenHash": digest(value),
        "claimedClientIdHash": {"$in": [None, "", hashed]},
    }
    ts = now()
    fields = {
        "claimedClientIdHash": hashed,
        "lastUsedAtIso": ts,
        "claimedAtIso": {"$ifNull": ["$claimedAtIso", ts]},
        "claimedAddress": {"$ifNull": ["$claimedAddress", {"$literal": req.client.host[:64]}]},
    }
    return await database.integrationTokens.find_one_and_update(
        match, [{"$set": fields}], return_document=ReturnDocument.AFTER
    )


async def issue(database, user, kind, data, callback="", public=""):
    uid = user["userId"]
    owned = [t for t in await tokens(database, uid) if (t.get("scope") or "integration") == kind]
    if public:
        for t in owned:
            if t.get("oauthClientId") == public:
                return t, None
    if len(owned) >= 3:
        raise HTTPException(409)
    days = data.get("expiresInDays", 90)
    if type(days) is not int or not 1 <= days <= 365:
        raise HTTPException(400)
    value = "msc_" + secrets.token_urlsafe(32)
    ts = utc()
    token = {
        "_id": str(uuid.uuid4()),
        "ownerUserId": uid,
        "scope": kind,
        "name": text(data, "name")[:80] or f"Integration key {len(owned) + 1}",
        "tokenHash": digest(value),
        "tokenPrefix": value[:12],
        "createdAtIso": iso(ts),
        "expiresAtIso": iso(ts + timedelta(days=days)),
        "redirectUri": callback,
        "oauthClientId": public,
    }
    await database.integrationTokens.insert_one(token)
    return token, value


async def save(database, user, kind, owned, data):
    revision = data.get("accessRevision")
    mcp = data.get("mcpAccess")
    clients = data.get("clients") or []
    if type(revision) is not int or revision < 0 or mcp not in modes or not isinstance(clients, list):
        raise HTTPException(400)
    allowed = {t["_id"] for t in owned if (t.get("scope") or "integration") in (kind, "mcp")}
    values = {t["_id"]: mode(user, t["_id"]).upper() for t in owned}
    seen = set()
    for c in clients:
        key = text(c, "id")
        if not key or key in seen or c.get("accessMode") not in modes:
            raise HTTPException(400)
        if key not in allowed:
            raise HTTPException(409)
        values[key] = c["accessMode"].upper()
        seen.add(key)
    match = {"userId": user["userId"], "integrationAccess.revision": revision}
    if not revision:
        match = {"userId": user["userId"], "$or": [{"integrationAccess": None}, {"integrationAccess.revision": 0}]}
    value = {"revision": revision + 1, "mcp": mcp.upper(), "clients": values}
    result = await database.users.update_one(match, {"$set": {"integrationAccess": value}})
    if not result.matched_count:
        raise HTTPException(409)
    user["integrationAccess"] = value


async def settings(req):
    user = await identify(req)
    database = db(req)
    kind = "admin-client" if req.url.path.startswith("/admin/") else "mcp" if "/mcp/" in req.url.path else "integration"
    if kind == "admin-client" and not admin(user):
        raise HTTPException(403)
    uid = user["userId"]
    if req.method == "DELETE":
        match = {"ownerUserId": uid, "scope": kind, "_id": req.path_params["id"]}
        result = await database.integrationTokens.update_one(match, {"$set": {"revokedAtIso": now()}})
        if kind == "mcp" and result.matched_count:
            await database.mcpAuthorizations.update_many({"tokenId": match["_id"]}, {"$set": {"revoked": True}})
        return Response(status_code=200 if result.matched_count else 404)
    if req.method == "POST":
        data = await body(req) if await req.body() else {}
        uri = text(data, "redirectUri") if kind == "mcp" else ""
        if kind == "mcp" and (not 1 <= len(text(data, "name")) <= 80 or uri and not redirect(uri)):
            raise HTTPException(400)
        token, value = await issue(database, user, kind, data, uri)
        result = (
            {"client": connection(token, user), "secret": value}
            if kind == "mcp"
            else {"token": token_view(token, user), "value": value}
        )
        return JSONResponse(result, headers={"Cache-Control": "no-store"})
    owned = await tokens(database, uid)
    if req.method == "PUT":
        await save(database, user, kind, owned, await body(req))
    base, origin = await endpoint(database)
    mcp = {
        "resource": origin + "/mcp/private",
        "maxClients": 3,
        "remoteEnabled": demo_realm == is_demo(req),
        "accessMode": mode(user),
        "clients": [connection(t, user) for t in owned if t.get("scope") == "mcp"],
    }
    if kind == "mcp":
        return JSONResponse(mcp)
    return JSONResponse(
        {
            "baseUrl": "/api/admin-client/v1" if kind == "admin-client" else base,
            "maxActiveTokens": 3,
            "maxBatchSize": 1000,
            "tokens": [token_view(t, user) for t in owned if (t.get("scope") or "integration") == kind],
            "mcp": mcp,
            "accessRevision": (user.get("integrationAccess") or {}).get("revision", 0),
        }
    )


routes = []
for kind, path in paths.items():
    clients = path + ("/clients" if kind == "mcp" else "/tokens")
    routes.extend(
        [
            Route(path + "/settings", settings, methods=["GET"] if kind == "mcp" else ["GET", "PUT"]),
            Route(clients, settings, methods=["POST"]),
            Route(clients + "/{id}", settings, methods=["DELETE"]),
        ]
    )
