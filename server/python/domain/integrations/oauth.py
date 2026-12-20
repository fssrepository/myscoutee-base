import base64
import re
import secrets
import uuid
from datetime import datetime, timedelta
from urllib.parse import parse_qsl, unquote_plus, urlencode

from base.common.bootstrap import db, is_demo, text
from base.domain.accounts.session import body, identify
from starlette.exceptions import HTTPException
from starlette.responses import JSONResponse
from starlette.routing import Route

from .settings import (
    claim,
    demo_realm,
    digest,
    endpoint,
    issue,
    mode,
    realm,
    redirect,
    scope,
    utc,
    valid,
)

no_store = {"Cache-Control": "no-store", "Pragma": "no-cache"}


def error(reason="invalid_grant", status=400):
    return JSONResponse({"error": reason}, status, headers=no_store)


async def metadata(req):
    _, origin = await endpoint(realm(req))
    if req.url.path.endswith("/resource"):
        return JSONResponse(
            {
                "resource": origin + "/mcp/private",
                "authorization_servers": [origin],
                "scopes_supported": [scope],
                "bearer_methods_supported": ["header"],
            }
        )
    return JSONResponse(
        {
            "issuer": origin,
            "authorization_endpoint": origin + "/mcp/authorize",
            "token_endpoint": origin + "/api/mcp/oauth/token",
            "registration_endpoint": origin + "/api/mcp/oauth/register",
            "response_types_supported": ["code"],
            "grant_types_supported": ["authorization_code", "refresh_token"],
            "token_endpoint_auth_methods_supported": ["none", "client_secret_basic", "client_secret_post"],
            "code_challenge_methods_supported": ["S256"],
            "scopes_supported": [scope],
            "authorization_response_iss_parameter_supported": True,
        }
    )


async def register(req):
    data = await body(req)
    name = text(data, "client_name")
    urls = data.get("redirect_uris")
    grants = data.get("grant_types", ["authorization_code"])
    if not (
        1 <= len(name) <= 80
        and isinstance(urls, list)
        and 1 <= len(urls) <= 5
        and data.get("scope", scope) == scope
        and data.get("token_endpoint_auth_method", "none") == "none"
        and data.get("response_types", ["code"]) == ["code"]
        and isinstance(grants, list)
        and "authorization_code" in grants
        and all(g in ("authorization_code", "refresh_token") for g in grants)
    ):
        return error("invalid_client_metadata")
    if not all(isinstance(s, str) and redirect(s) for s in urls):
        return error("invalid_request")
    rows = realm(req).mcpOAuthClients
    ts = utc()
    if (
        await rows.count_documents({"createdAt": {"$gt": ts - timedelta(minutes=1)}}, limit=60) >= 60
        or await rows.count_documents({}, limit=10000) >= 10000
    ):
        return error("temporarily_unavailable", 429)
    cid = "mcp_" + str(uuid.uuid4())
    urls = list(dict.fromkeys(urls))
    await rows.insert_one(
        {"_id": cid, "name": name, "redirectUris": urls, "createdAt": ts, "expiresAt": ts + timedelta(days=90)}
    )
    return JSONResponse(
        {
            "client_id": cid,
            "client_id_issued_at": int(ts.timestamp()),
            "client_name": name,
            "redirect_uris": urls,
            "token_endpoint_auth_method": "none",
            "grant_types": ["authorization_code", "refresh_token"],
            "response_types": ["code"],
            "scope": scope,
        },
        201,
        headers=no_store,
    )


async def client(database, cid):
    if cid.startswith("mcp_"):
        return await database.mcpOAuthClients.find_one({"_id": cid, "expiresAt": {"$gt": utc()}})
    return await database.integrationTokens.find_one(
        {"_id": cid, "scope": "mcp", "oauthClientId": {"$in": ["", None]}, **valid()}
    )


async def authorize(req):
    user = await identify(req)
    uid = user["userId"]
    if is_demo(req) != demo_realm:
        raise HTTPException(403)
    data = await body(req)
    consent = req.url.path.endswith("/consent")
    auth = data.get("authorization") if consent else data
    if not isinstance(auth, dict):
        raise HTTPException(400)
    database = db(req)
    _, origin = await endpoint(database)
    cid, uri, challenge = (text(auth, k) for k in ("clientId", "redirectUri", "codeChallenge"))
    state = auth.get("state")
    entry = await client(database, cid)
    resource = origin + "/mcp/private"
    if not (
        entry
        and auth.get("responseType") == "code"
        and auth.get("codeChallengeMethod") == "S256"
        and re.fullmatch("[a-zA-Z0-9_-]{43}", challenge)
        and auth.get("scope") == scope
        and auth.get("resource") == resource
        and (state is None or isinstance(state, str) and len(state) <= 1024)
        and redirect(uri)
        and uri in entry.get("redirectUris", [entry.get("redirectUri")])
    ):
        raise HTTPException(400)
    if entry.get("ownerUserId", uid) != uid or consent and data.get("profileId", uid) != uid:
        raise HTTPException(403)
    public = cid.startswith("mcp_")
    if not consent:
        token = (
            await database.integrationTokens.find_one(
                {"oauthClientId": cid, "ownerUserId": uid, "scope": "mcp", **valid()}
            )
            if public
            else entry
        )
        return JSONResponse(
            {
                "clientName": entry["name"],
                "profileName": user["name"],
                "groupName": None,
                "redirectUri": uri,
                "profileId": uid,
                "accessMode": mode(user, token["_id"] if token else "", True),
            }
        )
    reply = {"error": "access_denied", "iss": origin}
    if data.get("approve") is True:
        if mode(user) == "blocked":
            raise HTTPException(400)
        token = (await issue(database, user, "mcp", entry, uri, cid))[0] if public else entry
        code = "mcc_" + secrets.token_urlsafe(32)
        await database.mcpAuthorizations.insert_one(
            {
                "_id": digest(code),
                "kind": "code",
                "clientId": cid,
                "tokenId": token["_id"],
                "ownerUserId": uid,
                "resource": resource,
                "redirectUri": uri,
                "challenge": challenge,
                "expiresAt": utc() + timedelta(minutes=5),
                "revoked": False,
            }
        )
        reply = {"code": code, "iss": origin}
    if state is not None:
        reply["state"] = state
    return JSONResponse({"url": uri + ("&" if "?" in uri else "?") + urlencode(reply)}, headers=no_store)


async def connection(database, grant):
    if not grant:
        return None
    token = await database.integrationTokens.find_one(
        {"_id": grant["tokenId"], "ownerUserId": grant["ownerUserId"], "scope": "mcp", **valid()}
    )
    return token if token and (token.get("oauthClientId") or token["_id"]) == grant["clientId"] else None


async def exchange(req):
    if req.headers.get("content-type", "").split(";")[0] != "application/x-www-form-urlencoded":
        return error("invalid_request")
    pairs = parse_qsl((await req.body()).decode(), keep_blank_values=True)
    data = dict(pairs)
    if len(data) != len(pairs):
        return error("invalid_request")
    cid, secret = text(data, "client_id"), data.get("client_secret")
    auth = req.headers.get("authorization", "")
    if auth:
        if not auth.lower().startswith("basic ") or secret is not None:
            return error("invalid_request")
        try:
            cid, secret = map(unquote_plus, base64.b64decode(auth[6:], validate=True).decode().split(":", 1))
        except ValueError:
            return error("invalid_client")
    database = realm(req)
    if not await client(database, cid):
        return error("invalid_client")
    if cid.startswith("mcp_"):
        if secret is not None:
            return error("unauthorized_client")
    elif not secret or (await claim(req, database, secret, cid, "mcp") or {}).get("_id") != cid:
        return error("unauthorized_client")
    _, origin = await endpoint(database)
    resource = origin + "/mcp/private"
    if data.get("resource") != resource:
        return error("invalid_target")
    if data.get("scope", scope) != scope:
        return error("invalid_scope")
    rows = database.mcpAuthorizations
    ts = utc()
    match = {"clientId": cid, "resource": resource, "revoked": {"$ne": True}, "expiresAt": {"$gt": ts}}
    access, refresh = "mca_" + secrets.token_urlsafe(32), "mcr_" + secrets.token_urlsafe(32)
    fields = {"accessHash": digest(access), "refreshHash": digest(refresh), "accessExpiresAt": ts + timedelta(hours=1)}
    if data.get("grant_type") == "authorization_code":
        verifier = text(data, "code_verifier")
        if not re.fullmatch("[A-Za-z0-9._~-]{43,128}", verifier):
            return error()
        code = await rows.find_one_and_delete(
            {
                **match,
                "_id": digest(text(data, "code")),
                "kind": "code",
                "challenge": digest(verifier),
                "redirectUri": text(data, "redirect_uri"),
            }
        )
        token = await connection(database, code)
        if not token:
            return error()
        expires = datetime.fromisoformat(token["expiresAtIso"].replace("Z", "+00:00"))
        await rows.insert_one(
            {
                "_id": str(uuid.uuid4()),
                "kind": "grant",
                "clientId": cid,
                "resource": resource,
                "revoked": False,
                "tokenId": token["_id"],
                "ownerUserId": token["ownerUserId"],
                "expiresAt": expires,
                "usedRefreshHashes": [],
                **fields,
            }
        )
    elif data.get("grant_type") == "refresh_token":
        old = digest(text(data, "refresh_token"))
        grant = await rows.find_one_and_update(
            {**match, "kind": "grant", "refreshHash": old}, {"$set": fields, "$push": {"usedRefreshHashes": old}}
        )
        if not grant:
            await rows.update_many(
                {"clientId": cid, "kind": "grant", "usedRefreshHashes": old}, {"$set": {"revoked": True}}
            )
            return error()
        if not await connection(database, grant):
            return error()
        expires = grant["expiresAt"]
    else:
        return error("unsupported_grant_type")
    return JSONResponse(
        {
            "access_token": access,
            "refresh_token": refresh,
            "token_type": "Bearer",
            "scope": scope,
            "expires_in": min(3600, max(0, int((expires - ts).total_seconds()))),
        },
        headers=no_store,
    )


routes = [
    Route("/mcp/oauth/metadata", metadata),
    Route("/mcp/oauth/resource", metadata),
    Route("/mcp/oauth/register", register, methods=["POST"]),
    Route("/mcp/oauth/token", exchange, methods=["POST"]),
    Route("/integrations/mcp/authorization", authorize, methods=["POST"]),
    Route("/integrations/mcp/consent", authorize, methods=["POST"]),
]
