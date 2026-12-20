"""Publish one readiness lease per monolith, including on worker replacement."""

import asyncio
import fcntl
import logging
import os
import re
from pathlib import Path
from urllib.parse import urlsplit
from uuid import uuid4

import httpx

log = logging.getLogger(__name__)


def option(name, default=""):
    return os.getenv("MYSCOUTEE_RUNTIME_STATUS_" + name, default).strip()


def start(app, healthy):
    if option("ENABLED").lower() != "true":
        return None
    endpoint = option("URL")
    u = urlsplit(endpoint)
    service = option("SERVICE", "profilemanagement")
    if (
        u.scheme not in ("http", "https")
        or not u.hostname
        or u.username is not None
        or "#" in endpoint
        or not re.fullmatch(r"[a-zA-Z0-9_-]{1,64}", service)
    ):
        raise ValueError("Invalid runtime-status destination")
    return asyncio.create_task(publish(app, healthy, service, endpoint))


async def publish(app, healthy, service, endpoint):
    with open("/tmp/myscoutee-status.lock", "a") as lease:
        while True:
            try:
                fcntl.flock(lease, fcntl.LOCK_EX | fcntl.LOCK_NB)
                break
            except BlockingIOError:
                await asyncio.sleep(5)
        instance = str(uuid4())
        async with httpx.AsyncClient(trust_env=False, timeout=1) as client:

            async def send(ready):
                try:
                    token = option("TOKEN") or Path(option("TOKEN_FILE")).read_text().strip()
                    if len(token) < 32:
                        return False
                    headers = {"X-MyScoutee-Service": service, "Authorization": "Bearer " + token}
                    async with asyncio.timeout(1):
                        res = await client.post(endpoint, headers=headers, json={"instance": instance, "ready": ready})
                    return res.status_code == 204
                except (OSError, ValueError, httpx.HTTPError):
                    return False

            available = True
            try:
                while True:
                    try:
                        async with asyncio.timeout(3):
                            ready = await healthy(app)
                    except TimeoutError:
                        ready = False
                    accepted = await send(ready)
                    if available != accepted:
                        log.warning("Runtime status accepted: %s", accepted)
                        available = accepted
                    await asyncio.sleep(5)
            finally:
                await send(False)
