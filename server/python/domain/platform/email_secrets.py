import hmac
import os
from urllib.parse import urlsplit

import httpx
from base.common.bootstrap import is_demo
from base.domain.accounts.session import body
from starlette.exceptions import HTTPException
from starlette.responses import JSONResponse
from starlette.routing import Route

from .credentials import seal, unseal

prefix = "MYSCOUTEE_REMOTE_EMAIL_SECRETS_"
path = "/_internal/v1/platform/email-secrets/"
token = os.getenv(prefix + "COMMAND_TOKEN", "")
role = os.getenv("MYSCOUTEE_ASSEMBLY", "monolith")
purposes = {"PROVIDER": "operator-email-provider", "UNSUBSCRIBE": "email-unsubscribe-v1"}


def apply(operation, data):
    purpose = purposes.get(data.get("purpose"))
    if not purpose:
        raise HTTPException(400)
    if operation == "encrypt":
        raw = data.get("plaintext")
        if not isinstance(raw, str) or not raw.strip() or len(raw) > 65536:
            raise HTTPException(400)
        return seal(purpose, raw)
    if not isinstance(data.get("envelope"), dict):
        raise HTTPException(400)
    return unseal(purpose, data["envelope"])


async def handle(req):
    if not token or not hmac.compare_digest(
        req.headers.get("authorization", "").encode(), ("Bearer " + token).encode()
    ):
        raise HTTPException(401)
    if req.headers.get("x-myscoutee-session-mode") not in ("REAL", "DEMO"):
        raise HTTPException(400)
    if len(await req.body()) > 1 << 20:
        raise HTTPException(413)
    value = apply(req.url.path.rsplit("/", 1)[1], await body(req))
    return JSONResponse({"resolved": True, "value": value}, headers={"Cache-Control": "no-store"})


routes = [Route(path + op, handle, methods=["POST"]) for op in ("encrypt", "decrypt")] if role == "identity" else []


async def secret(req, operation, purpose, **payload):
    data = {"purpose": purpose, **payload}
    if role == "monolith":
        return apply(operation, data)
    origin = os.getenv(prefix + "URL", "").rstrip("/")
    url = urlsplit(origin)
    if (
        not token
        or not url.hostname
        or url.username
        or url.path
        or url.query
        or url.fragment
        or not (url.scheme == "https" or url.scheme == "http" and os.getenv(prefix + "ALLOW_INSECURE_HTTP") == "true")
    ):
        raise HTTPException(503)
    headers = {"Authorization": "Bearer " + token, "X-MyScoutee-Session-Mode": "DEMO" if is_demo(req) else "REAL"}
    try:
        async with httpx.AsyncClient(timeout=5, trust_env=False) as client:
            response = await client.post(origin + path + operation, json=data, headers=headers)
            response.raise_for_status()
            if len(response.content) > 1 << 20:
                raise HTTPException(503)
            result = response.json()
            if result.get("resolved") is True and isinstance(
                result.get("value"), dict if operation == "encrypt" else str
            ):
                return result["value"]
    except (httpx.HTTPError, ValueError):
        pass
    raise HTTPException(503)
