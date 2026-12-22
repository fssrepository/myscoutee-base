import asyncio
import hmac
import json
import os
import re
from urllib.parse import urlsplit

import httpx

from base.common.bootstrap import db
from base.domain.help.documents import language
from starlette.responses import JSONResponse
from starlette.routing import Route


path = "/_internal/v1/localization/bundle"
assembly = os.getenv("MYSCOUTEE_ASSEMBLY") or "monolith"
consumer = assembly not in ("communication", "monolith")


def credential():
    token = os.environ["MYSCOUTEE_REMOTE_LOCALIZATION_READ_TOKEN"]
    if not re.fullmatch(r"[a-zA-Z0-9_-]{43,128}", token):
        raise ValueError("Invalid localization credential")
    return "Bearer " + token


class Catalog:
    def __init__(self, database, demo=False):
        self.mode = "DEMO" if demo else "REAL"
        self.database = database
        self.entries = {}
        self.lock = asyncio.Lock()

    async def remote(self, lang):
        origin = os.environ["MYSCOUTEE_REMOTE_LOCALIZATION_URL"].rstrip("/")
        url = urlsplit(origin)
        allow_http = os.getenv("MYSCOUTEE_REMOTE_LOCALIZATION_ALLOW_INSECURE_HTTP") == "true"
        if (not url.hostname or url.username is not None or url.path or url.query or url.fragment
                or not (url.scheme == "https" or (allow_http and url.scheme == "http"))):
            raise ValueError("Invalid localization origin")
        previous = self.entries.get(lang)
        query = {"lang": lang, "version": previous["version"] if previous else ""}
        headers = {"Authorization": credential(), "X-MyScoutee-Session-Mode": self.mode}
        async with httpx.AsyncClient(trust_env=False, timeout=httpx.Timeout(10, connect=2)) as http:
            async with http.stream("GET", origin + path, params=query, headers=headers) as res:
                res.raise_for_status()
                raw = bytearray()
                async for chunk in res.aiter_bytes():
                    if len(raw) + len(chunk) > 2 << 20:
                        raise ValueError("Oversized translation bundle")
                    raw.extend(chunk)
        reply = json.loads(raw)
        if reply["lang"] != lang or not isinstance(reply["version"], str):
            raise ValueError("Invalid translation bundle")
        if reply["data"] is None and previous and previous["version"] == reply["version"]:
            return previous
        if not isinstance(reply["data"], dict):
            raise ValueError("Invalid translations")
        self.entries[lang] = reply
        return reply

    async def load(self, lang):
        if consumer:
            return await self.remote(lang)
        async with self.lock:
            if lang not in self.entries:
                meta = await self.database.i18n_bundles.find_one({"lang": lang})
                data = {
                    m["key"]: m["value"]
                    async for m in self.database.i18n_messages.find({"lang": lang}, {"_id": 0, "key": 1, "value": 1})
                }
                self.entries[lang] = {"lang": lang, "version": (meta or {}).get("version", ""), "data": data}
            return self.entries[lang]

    async def watch(self):
        names = ["appSettings"] if consumer else ["i18n_bundles", "i18n_messages", "appSettings"]
        while True:
            try:
                async with await self.database.watch([{"$match": {"ns.coll": {"$in": names}}}]) as changes:
                    self.entries.clear()
                    async for _ in changes:
                        async with self.lock:
                            self.entries.clear()
            except Exception:
                self.entries.clear()
                await asyncio.sleep(5)

    async def settings(self):
        async with self.lock:
            if "settings" not in self.entries:
                self.entries["settings"] = await self.database.appSettings.find_one({}) or {}
            return self.entries["settings"]


async def message(req, key):
    catalog = req.app.state.catalogs[db(req)]
    selected = await catalog.load(language(req))
    return selected["data"].get(key) or (await catalog.load("en"))["data"].get(key)


async def bundle(req):
    data = await req.app.state.catalogs[db(req)].load(language(req))
    if req.query_params.get("version") == data["version"]:
        data = {**data, "data": None}
    return JSONResponse(data, headers={"Cache-Control": "no-store"})


async def internal(req):
    if not hmac.compare_digest(req.headers.get("authorization", "").encode(), credential().encode()):
        return JSONResponse({"code": "UNAUTHORIZED"}, status_code=401)
    mode = req.headers.get("x-myscoutee-session-mode")
    if mode not in ("REAL", "DEMO"):
        return JSONResponse({"code": "INVALID_REQUEST"}, status_code=400)
    state = req.app.state
    database = state.demo if mode == "DEMO" else state.real
    result = await state.catalogs[database].load(language(req, req.query_params.get("acceptLanguage", "")))
    if result["version"] and req.query_params.get("version") == result["version"]:
        result = {**result, "data": None}
    return JSONResponse(result)


routes = [Route("/i18n/bundle", bundle)]
if assembly == "communication":
    routes.append(Route(path, internal))
