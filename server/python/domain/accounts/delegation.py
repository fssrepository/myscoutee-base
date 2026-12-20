"""KVM authorization exchange. Only identity holds the signing key."""

import base64
import hashlib
import hmac
import ipaddress
import json
import os
import re
import secrets
import time
from pathlib import Path
from urllib.parse import urlsplit

import httpx
import jwt
from base.common.bootstrap import db, is_demo, text
from base.domain.media.session import media_profile, viewer
from cryptography.hazmat.primitives.serialization import (
    load_der_private_key,
    load_der_public_key,
)
from starlette.exceptions import HTTPException
from starlette.requests import HTTPConnection, Request
from starlette.responses import JSONResponse, Response

from .session import identify

spec = json.loads((Path(__file__).resolve().parents[3] / "resources/accounts/delegation.json").read_text())
prefix = "x-myscoutee-authorization-"
env = "MYSCOUTEE_DELEGATION_"


def public(path, method):
    return path in spec["publicActions"] or method in ("GET", "HEAD") and path in spec["publicReads"]


def target(req):
    uri = req.scope["raw_path"].decode("ascii")
    query = req.scope["query_string"]
    if query:
        uri += "?" + query.decode("ascii")
    if len(uri) > 4096 or not uri.startswith("/") or uri.startswith("//") or re.search(r"[\\#\x00-\x20\x7f]", uri):
        raise HTTPException(400)
    return uri


def digest(nonce):
    return hashlib.sha256(nonce.encode()).hexdigest()


class Delegation:
    def __init__(self, app, assembly):
        self.app, self.assembly = app, assembly
        self.key = load_der_public_key(base64.b64decode(os.environ[env + "PUBLIC_KEY"]))
        if self.key.key_size < 2048:
            raise ValueError("Invalid delegation key")
        if assembly == "identity":
            self.clients = json.loads(os.environ[env + "CLIENTS_JSON"])
            self.signer = load_der_private_key(base64.b64decode(os.environ[env + "PRIVATE_KEY"]), None)
            if self.signer.public_key() != self.key:
                raise ValueError("Mismatched delegation key")
        else:
            self.token = os.environ[env + "CLIENT_TOKEN"]
            self.origin = os.environ[env + "URL"].rstrip("/")
            u = urlsplit(self.origin)
            if (
                u.scheme != "https"
                and not (u.scheme == "http" and os.getenv(env + "ALLOW_INSECURE_HTTP") == "true")
                or not u.hostname
                or u.username
                or u.query
                or u.fragment
                or u.path
            ):
                raise ValueError("Invalid delegation service")
            self.client = httpx.AsyncClient(trust_env=False, timeout=httpx.Timeout(3, connect=1))

    async def exchange(self, req):
        client, nonce, method, peer, token = [
            req.headers.get(prefix + k, "") for k in ("client", "nonce", "method", "peer", "token")
        ]
        policy = self.clients.get(client, {})
        audience = "assembly:public:" + client
        path = req.url.path
        if (
            req.method != "POST"
            or not token
            or not hmac.compare_digest(token.encode(), policy.get("token", "").encode())
            or audience not in policy.get("audiences", [])
            or method not in ("GET", "HEAD", "OPTIONS", "POST", "PUT", "PATCH", "DELETE")
            or not re.fullmatch(r"[a-zA-Z0-9_-]{43}", nonce)
            or not any(path == s or path.startswith(s + "/") for s in spec["services"].get(client, []))
        ):
            raise HTTPException(401)
        try:
            ipaddress.ip_address(peer)
        except ValueError:
            raise HTTPException(401)
        mode = "DEMO" if is_demo(req) else "REAL"
        actor = media = None
        if path == "/media/private":
            _, user = await viewer(req)
            media = user["userId"]
            mode = "DEMO" if req.cookies.get("myscoutee_media_session", "").startswith("demo.") else "REAL"
        elif not public(path, method):
            user = await identify(req)
            now = int(time.time())
            claims = dict(
                iss=spec["issuer"],
                sub=user["userId"],
                aud=[audience],
                iat=now,
                nbf=now,
                exp=now + 30,
                jti=secrets.token_urlsafe(16),
                account=text(user, "accountUserId"),
                workspace=text(user, "workspaceGroupId"),
                account_present=isinstance(user.get("accountUserId"), str),
                workspace_present=isinstance(user.get("workspaceGroupId"), str),
                email=text(user, "email"),
                authority_version=1,
                authorities=[a for a, k in (("A", "admin"), ("O", "operator")) if user.get(k)],
                mode=mode,
                method=method,
                path=target(req),
                body_sha256=digest(nonce),
            )
            actor = jwt.encode(claims, self.signer, algorithm="RS256")
        return JSONResponse(dict(mode=mode, actor=actor, mediaUserId=media), headers={"Cache-Control": "no-store"})

    async def authorize(self, req):
        method = req.scope.get("method", "GET")
        uri = target(req)
        nonce = secrets.token_urlsafe(32)
        headers = {k: req.headers[k] for k in spec["headers"] if k in req.headers}
        if req.scope["type"] == "websocket":
            for key, field in (
                ("x-app-session-id", "sessionId"),
                ("x-demo-user-id", "userId"),
                ("authorization", "token"),
            ):
                if field in req.query_params and not headers.get(key):
                    headers[key] = ("Bearer " if key == "authorization" else "") + req.query_params[field]
        if sum(len(k) + len(v) for k, v in headers.items()) > 32768:
            raise HTTPException(400)
        headers.update(
            {
                prefix + k: v
                for k, v in dict(
                    client=self.assembly, token=self.token, nonce=nonce, method=method, peer=req.client.host
                ).items()
            }
        )
        try:
            res = await self.client.post(self.origin + uri, headers=headers)
            if res.status_code != 200:
                raise HTTPException(res.status_code if res.status_code in (401, 403) else 503)
            result = res.json()
            if req.url.path == "/media/private":
                uid = result["mediaUserId"]
                demo = req.cookies.get("myscoutee_media_session", "").startswith("demo.")
                if not uid or result["mode"] != ("DEMO" if demo else "REAL"):
                    raise HTTPException(401)
                database = req.app.state.demo if demo else req.app.state.real
                req.state.media = await media_profile(req, database, uid)
                return
            if result["mode"] != ("DEMO" if is_demo(req) else "REAL"):
                raise HTTPException(403)
            if public(req.url.path, method):
                return
            audience = "assembly:public:" + self.assembly
            claims = jwt.decode(
                result["actor"],
                self.key,
                algorithms=["RS256"],
                audience=audience,
                issuer=spec["issuer"],
                options={"require": ["exp", "nbf", "iat", "jti", "sub"]},
            )
            if (
                claims["aud"] != [audience]
                or claims["mode"] != result["mode"]
                or claims["method"] != method
                or claims["path"] != uri
                or claims["body_sha256"] != digest(nonce)
                or claims["authority_version"] != 1
                or claims["exp"] - claims["iat"] > 30
            ):
                raise HTTPException(503)
            user = dict(userId=claims["sub"], email=claims["email"])
            if claims["account_present"]:
                user["accountUserId"] = claims["account"]
            if claims["workspace_present"]:
                user["workspaceGroupId"] = claims["workspace"]
            path = req.url.path
            fields = (
                "devices"
                if path == "/activities/chats/devices"
                else "chats"
                if path.startswith("/activities/chats")
                else "notifications"
                if path in ("/notifications", "/notifications/sync")
                else None
            )
            if fields:
                profile = await db(req).users.find_one({"userId": claims["sub"]}, spec["profileFields"][fields])
                if profile is None:
                    raise HTTPException(401)
                user.update(profile)
            user.update(admin="A" in claims["authorities"], operator="O" in claims["authorities"])
            req.state.delegated = user
        except (httpx.HTTPError, jwt.PyJWTError, ValueError, TypeError, KeyError):
            raise HTTPException(503)

    async def __call__(self, scope, receive, send):
        if scope["type"] == "lifespan":
            try:
                await self.app(scope, receive, send)
            finally:
                if self.assembly != "identity":
                    await self.client.aclose()
            return
        if scope["path"] == "/health" or scope["path"].startswith("/_internal/"):
            return await self.app(scope, receive, send)
        req = Request(scope) if scope["type"] == "http" else HTTPConnection(scope)
        try:
            if self.assembly == "identity":
                if any(k.startswith(prefix) for k in req.headers):
                    return await (await self.exchange(req))(scope, receive, send)
            else:
                await self.authorize(req)
        except HTTPException as error:
            if scope["type"] == "websocket":
                return await send({"type": "websocket.close", "code": 1008})
            return await Response(status_code=error.status_code)(scope, receive, send)
        await self.app(scope, receive, send)
