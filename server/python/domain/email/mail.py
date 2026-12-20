import base64
import html
import json
import os
import re
from functools import lru_cache
from pathlib import Path
from urllib.parse import urljoin, urlsplit
from uuid import uuid4

from base.common.bootstrap import db, prod, strings, text
from base.domain.accounts.session import body, identify, now
from base.domain.help.documents import language
from base.domain.platform.email_secrets import secret
from pymongo.errors import DuplicateKeyError
from starlette.exceptions import HTTPException
from starlette.responses import HTMLResponse, JSONResponse
from starlette.routing import Route


async def settings(req):
    if not (await identify(req))["operator"]:
        raise HTTPException(403)
    rows = db(req).operatorEmailConfigurations
    current = await rows.find_one({"_id": "global"}) or {}
    rev = current.get("revision", 0)
    if req.method == "PUT":
        data = await body(req)
        if data.get("expectedRevision", 0) != rev:
            raise HTTPException(409)
        provider, sender, name, key = (text(data, k) for k in ("providerId", "fromEmail", "fromName", "credential"))
        if (
            provider not in ("", "sendgrid")
            or len(name) > 100
            or len(sender) > 254
            or sender
            and not re.fullmatch(r"[^\s@]+@[^\s@][^\s@.]*\.[^\s@]+", sender)
            or len(key) > 4096
            or "\n" in key
            or "\r" in key
        ):
            raise HTTPException(400)
        credential = current.get("credential")
        if data.get("clearCredential") or provider != text(current, "providerId"):
            credential = None
        if key:
            credential = await secret(req, "encrypt", "PROVIDER", plaintext=key)
        enabled = data.get("enabled") is True
        if enabled and not (provider and sender and credential):
            raise HTTPException(400)
        current = {
            "providerId": provider,
            "fromEmail": sender,
            "fromName": name,
            "credential": credential,
            "enabled": enabled,
            "updatedAtIso": now(),
        }
        try:
            r = await rows.update_one(
                {"_id": "global", "revision": rev}, {"$set": current, "$inc": {"revision": 1}}, upsert=rev == 0
            )
            if not r.matched_count and not r.upserted_id:
                raise HTTPException(409)
        except DuplicateKeyError:
            raise HTTPException(409)
        rev += 1
    return JSONResponse(
        {
            **strings(current, "providerId fromEmail fromName"),
            "revision": rev,
            "enabled": current.get("enabled") is True,
            "credentialConfigured": current.get("credential") is not None,
            "availableProviders": [{"id": "sendgrid", "label": "SendGrid", "icon": "mail", "palette": "blue"}],
        }
    )


@lru_cache
def template():
    return (Path(__file__).resolve().parents[3] / "resources/email/unsubscribe.html").read_text()


async def page(req):
    database = db(req)
    lang = language(req)
    labels = (await req.app.state.catalogs[database].load(lang))["data"]
    deployment = await database.deploymentConfigurations.find_one({"_id": "deployment-configuration"}, {"branding": 1})
    brand = deployment["branding"]
    nonce = str(uuid4())
    base = os.getenv("EMAIL_BASE_URL", "https://localhost" if prod else "http://localhost")
    logo = urljoin(base.rstrip("/") + "/", text(brand, "logoUrl"))
    if urlsplit(logo).scheme not in ("https", "http"):
        raise HTTPException(500)
    values = {"nonce": nonce, "lang": lang, "product": text(brand, "productName"), "logo": logo}

    def value(match):
        name = match[1]
        return html.escape(values.get(name, labels.get("email.unsubscribe." + name, "")))

    policy = f"default-src 'none'; img-src 'self' https: http:; style-src 'nonce-{nonce}'; script-src 'nonce-{nonce}'; connect-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'"
    return HTMLResponse(
        re.sub(r"{{(\w+)}}", value, template()),
        headers={"Cache-Control": "no-store", "Referrer-Policy": "no-referrer", "Content-Security-Policy": policy},
    )


async def unsubscribe(req):
    token = (await body(req)).get("token")
    if not isinstance(token, str) or not re.fullmatch(r"[a-zA-Z0-9_-]{20,2048}", token):
        raise HTTPException(400)
    try:
        envelope = json.loads(base64.urlsafe_b64decode(token + "=" * (-len(token) % 4)))
        ticket = json.loads(await secret(req, "decrypt", "UNSUBSCRIBE", envelope=envelope))
        recipient, mode = ticket["recipientHash"], ticket["mode"]
        if not re.fullmatch("[a-f0-9]{64}", recipient) or mode not in ("DEMO", "REAL"):
            raise ValueError()
    except (ValueError, TypeError, KeyError, HTTPException):
        raise HTTPException(400)
    rows = (req.app.state.demo if mode == "DEMO" else req.app.state.real).emailUnsubscriptions
    match = {"_id": recipient}
    if req.url.path.endswith("/status"):
        result = await rows.find_one(match, {"_id": 1}) is not None
    else:
        try:
            await rows.update_one(match, {"$setOnInsert": {"unsubscribedAtIso": now()}}, upsert=True)
            result = True
        except DuplicateKeyError:
            result = await rows.find_one(match, {"_id": 1}) is not None
    return JSONResponse({"unsubscribed": result}, headers={"Cache-Control": "no-store"})


routes = [Route("/operator/email-configuration", settings, methods=["GET", "PUT"])]
for path in ("/public/email/unsubscribe", "/api/public/email/unsubscribe"):
    routes.extend(
        [
            Route(path, page),
            Route(path, unsubscribe, methods=["POST"]),
            Route(path + "/status", unsubscribe, methods=["POST"]),
        ]
    )
