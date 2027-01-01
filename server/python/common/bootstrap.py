import hashlib
import os
import uuid
from contextlib import asynccontextmanager
from pathlib import Path
from urllib.parse import quote

from pymongo import AsyncMongoClient
from redis.asyncio import Redis
from starlette.exceptions import HTTPException
from starlette.responses import JSONResponse

from . import mobile

prod = os.getenv("SPRING_PROFILES_ACTIVE") == "prod"
headers = {
    "X-Content-Type-Options": "nosniff",
    "X-Frame-Options": "DENY",
    "Referrer-Policy": "strict-origin-when-cross-origin",
    "Permissions-Policy": "geolocation=(), microphone=(), camera=()",
    "Cache-Control": "no-cache, no-store, max-age=0, must-revalidate",
}


def concurrency():
    count = os.process_cpu_count() or 1
    quota = Path("/sys/fs/cgroup/cpu.max")
    if quota.exists():
        cores, period = quota.read_text().split()
        if cores != "max":
            count = min(count, -(-int(cores) // int(period)))
    return int(os.getenv("WEB_CONCURRENCY", count))


def database(name, uri):
    if not uri:
        user = os.getenv("MONGODB_USERNAME") or os.getenv("MONGO_APP_USERNAME", "guest")
        password = os.getenv("MONGODB_PASSWORD") or os.getenv("MONGO_APP_PASSWORD", "guest")
        host = os.getenv("MONGODB_HOST", "mongodb" if prod else "localhost")
        port = os.getenv("MONGODB_PORT", "27017")
        replica = os.getenv("MONGODB_REPLICA_SET")
        uri = f"mongodb://{quote(user, safe='')}:{quote(password, safe='')}@{host}:{port}/{name}"
        if replica:
            uri += "?replicaSet=" + quote(replica, safe="")
    return AsyncMongoClient(uri, serverSelectionTimeoutMS=5000, maxPoolSize=32, tz_aware=True)[name]


@asynccontextmanager
async def lifespan(app, *, initialize=None):
    name = os.getenv("MONGODB_DATABASE", "production_db" if prod else "demo_db")
    uri = os.getenv("SPRING_MONGODB_URI")
    demo_name = os.getenv("MONGODB_DEMO_DATABASE") or name
    demo_uri = os.getenv("MONGODB_DEMO_URI")
    real = database(name, uri)
    demo = real if (demo_name, demo_uri) == (name, uri) else database(demo_name, demo_uri)
    redis = Redis(
        host=os.getenv("SPRING_DATA_REDIS_HOST", "redis" if prod else "localhost"),
        port=int(os.getenv("SPRING_DATA_REDIS_PORT", "6379")),
        socket_connect_timeout=3,
    )
    app.state.real, app.state.demo, app.state.redis = real, demo, redis
    import asyncio

    from base.domain.localization.bundle import Catalog

    watchers = []
    try:
        if initialize:
            await initialize(real)
            if demo is not real:
                await initialize(demo)
        app.state.catalogs = {database: Catalog(database, database is not real) for database in {real, demo}}
        watchers = (
            [asyncio.create_task(c.watch()) for c in app.state.catalogs.values()]
            if os.getenv("MONGODB_REPLICA_SET")
            else []
        )
        from .runtime import start

        publisher = start(app, healthy)
        if publisher:
            watchers.append(publisher)
        if getattr(app.state, "jobs", None):
            from base.domain.notifications.jobs import schedule

            watchers.append(asyncio.create_task(schedule(app, app.state.jobs)))
        yield
    finally:
        for task in watchers:
            task.cancel()
        await asyncio.gather(*watchers, return_exceptions=True)
        await redis.aclose()
        if demo is not real:
            await demo.client.close()
        await real.client.close()


def is_demo(req):
    return any(
        s.strip().lower() == "demo"
        for s in (req.headers.get("x-app-session-kind", ""), req.query_params.get("sessionKind", ""))
    )


def db(req):
    return req.app.state.demo if is_demo(req) else req.app.state.real


async def healthy(app):
    try:
        await app.state.real.command("ping")
        await app.state.redis.ping()
        return True
    except Exception:
        return False


async def health(req):
    if await healthy(req.app):
        return JSONResponse({"status": "UP"})
    return JSONResponse({"status": "DOWN"}, 503)


def integer(value, default):
    if value is None or not value.strip():
        return default
    raw = value.strip()
    if not raw.removeprefix("-").removeprefix("+").isascii() or not raw.lstrip("+-").isdigit() or len(raw) > 11:
        raise HTTPException(400)
    try:
        n = int(raw)
    except ValueError:
        raise HTTPException(400)
    if not -2147483648 <= n <= 2147483647:
        raise HTTPException(400)
    return n


def text(doc, field):
    value = doc.get(field)
    return value.strip() if isinstance(value, str) else ""


def strings(doc, names):
    return {k: text(doc, k) for k in names.split()}


class ResponseHeaders:
    def __init__(self, app):
        self.app = app

    async def __call__(self, scope, receive, send):
        async def respond(message):
            if message["type"] == "http.response.start":
                for key, agent in scope["headers"]:
                    if key == b"user-agent":
                        if value := mobile.update(agent):
                            message["headers"].append((b"x-myscoutee-mobile-build", value))
                        break
                active = {k for k, _ in message["headers"]}
                message["headers"].extend((k, v) for k, v in extra_headers if k not in active)
            await send(message)

        await self.app(scope, receive, respond)


extra_headers = [(k.lower().encode(), v.encode()) for k, v in headers.items()]


def name_uuid(name):
    return str(uuid.UUID(bytes=hashlib.md5(name.encode(), usedforsecurity=False).digest(), version=3))
