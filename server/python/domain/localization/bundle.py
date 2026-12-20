import asyncio

from base.common.bootstrap import db
from base.domain.help.documents import language
from starlette.responses import JSONResponse
from starlette.routing import Route


class Catalog:
    def __init__(self, database):
        self.database = database
        self.entries = {}
        self.lock = asyncio.Lock()

    async def load(self, lang):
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
        names = ["i18n_bundles", "i18n_messages", "appSettings"]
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


routes = [Route("/i18n/bundle", bundle)]
