import fcntl
import hashlib
import json
import os
import re
import secrets
import shutil
import time
from pathlib import Path

from base.common.bootstrap import db, is_demo
from base.domain.accounts.session import body, identify, now
from base.domain.notifications.releases import notify
from starlette.background import BackgroundTask
from starlette.concurrency import run_in_threadpool
from starlette.exceptions import HTTPException
from starlette.responses import JSONResponse
from starlette.routing import Route

from .releases import (
    config,
    current,
    directory,
    fetch,
    flag,
    job,
    job_id,
    jobs,
    overview,
    package,
    recovery,
    releases,
    root,
    spec,
    status,
    version,
)

base = "/operator/updates"


def sync(path):
    fd = os.open(path, os.O_DIRECTORY | os.O_NOFOLLOW)
    try:
        os.fsync(fd)
    finally:
        os.close(fd)


def record(path, value, replace=False):
    tmp = path.with_name("." + secrets.token_hex(16) + ".tmp")
    with os.fdopen(os.open(tmp, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600), "w") as f:
        json.dump(value, f, separators=(",", ":"))
        f.flush()
        os.fsync(f.fileno())
    try:
        if replace:
            tmp.replace(path)
        else:
            os.link(tmp, path)
    finally:
        tmp.unlink(missing_ok=True)
    sync(path.parent)


def progress(folder, row, phase, percent):
    row.update(phase=phase, percent=percent, message=spec["messages"][phase], updatedAt=now())
    record(folder / "status.json", row, True)
    with os.fdopen(
        os.open(folder / "events.ndjson", os.O_APPEND | os.O_CREAT | os.O_WRONLY | os.O_NOFOLLOW, 0o600), "a"
    ) as f:
        f.write(json.dumps(row, separators=(",", ":")) + "\n")
        f.flush()
        os.fsync(f.fileno())


def stage(lock, folder, row, m, prior):
    partial = folder / ".artifact.part"
    published = False
    try:
        progress(folder, row, "DOWNLOADING", 10)
        size = m["artifactSizeBytes"]
        h = hashlib.sha256()
        with partial.open("xb") as file:

            def write(chunk):
                file.write(chunk)
                h.update(chunk)
                percent = 10 + file.tell() * 50 // size
                if percent >= row["percent"] + 5:
                    progress(folder, row, "DOWNLOADING", percent)

            if fetch(m["artifactUrl"], size, write) != size or "sha256:" + h.hexdigest() != m["artifactSha256"]:
                return
            file.flush()
            os.fsync(file.fileno())
        partial.rename(folder / "myscoutee.deb")
        progress(folder, row, "STAGING", 65)
        record(
            root / "requests" / (row["jobId"] + ".json"),
            dict(
                schema_version=1,
                job_id=row["jobId"],
                requested_at=row["requestedAt"],
                requested_by=row["requestedBy"],
                manifest_hash=row["manifestHash"],
                release_version=m["releaseVersion"],
                channel=m["channel"],
                artifact_name="myscoutee.deb",
                artifact_size_bytes=size,
                artifact_sha256=m["artifactSha256"],
                package_signing_key_id=m["packageSigningKeyId"],
                package_signature=m["packageSignature"],
                rollback_job_id=prior,
            ),
        )
        published = True
        progress(folder, row, "AWAITING_HOST", 70)
    finally:
        try:
            if not published:
                partial.unlink(missing_ok=True)
                progress(folder, row, "FAILED", 100)
        finally:
            os.close(lock)


def approve(actor, announcement, prior):
    if not actor or len(actor) > 160 or "\n" in actor or "\r" in actor:
        raise HTTPException(400)
    if prior:
        if not job_id.fullmatch(prior):
            raise HTTPException(400)
        point = recovery() if directory(root) else None
        if not point or point["jobId"] != prior:
            raise HTTPException(409)
        item = releases(point["targetVersion"])
        if item["updateManifest"]["artifactSha256"] != point["artifactSha256"]:
            raise HTTPException(409)
    else:
        if not isinstance(announcement, str) or not re.fullmatch("ann_[0-9a-f]{32}", announcement):
            raise HTTPException(400)
        items = releases()["items"]
        if len(items) != 1 or items[0]["announcementId"] != announcement:
            raise HTTPException(409)
        item = items[0]
    m = item["updateManifest"]
    if not prior and (
        not version(m["minimumCompatibleVersion"]) <= version(current) <= version(m["maximumCompatibleVersion"])
        or version(m["releaseVersion"]) <= version(current)
    ):
        raise HTTPException(409)
    for path in (root, root / "jobs", root / "requests", root / "staging"):
        path.mkdir(mode=0o700, parents=True, exist_ok=True)
        directory(path)
    lock = os.open(root / "staging", os.O_DIRECTORY | os.O_NOFOLLOW)
    try:
        try:
            fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except BlockingIOError:
            raise HTTPException(409)
        if any((root / "requests").glob("upd_*.json")) or any(
            row and row["phase"] not in spec["terminal"] for row in (status("jobs", id) for id in jobs("jobs"))
        ):
            raise HTTPException(409)
        reserve = int(config("STAGING_SAFETY_RESERVE_BYTES", "536870912"))
        if reserve < 0 or shutil.disk_usage(root / "staging").free < reserve + m["artifactSizeBytes"]:
            raise HTTPException(507)
        id = "upd_" + secrets.token_hex(16)
        folder = root / "staging" / id
        folder.mkdir(mode=0o700)
        sync(folder.parent)
        row = dict(
            schemaVersion=1,
            jobId=id,
            requestedAt=now(),
            requestedBy=actor,
            currentVersion=current,
            targetVersion=m["releaseVersion"],
            manifestHash=item["updateManifestHash"],
            channel=m["channel"],
            artifactSha256=m["artifactSha256"],
            monitorToken=None,
            backupPath=None,
        )
        progress(folder, row, "CHECKING", 5)
        response = row.copy()
        if flag("MONITOR_ENABLED"):
            token = secrets.token_hex(32)
            record(
                folder / "monitor.json",
                dict(
                    jobId=id, tokenSha256=hashlib.sha256(token.encode()).hexdigest(), expiresAt=int(time.time()) + 3600
                ),
            )
            response["monitorToken"] = token
        return JSONResponse(response, 202, background=BackgroundTask(stage, lock, folder, row, m, prior))
    except BaseException:
        os.close(lock)
        raise


async def handle(req):
    u = await identify(req)
    if not u["operator"]:
        raise HTTPException(403)
    id = req.path_params.get("id")
    demo = is_demo(req)
    if req.method == "POST":
        data = await body(req) if not id else {}
        if demo or not flag("ENABLED"):
            raise HTTPException(409)
        return await run_in_threadpool(approve, u["userId"], data.get("announcementId"), id)
    if req.url.path.startswith(base + "/releases"):
        exact = req.path_params.get("version")
        page = await run_in_threadpool(releases, exact)
        if not exact:
            await publish(req.app.state, [db(req)], page)
        return JSONResponse(page)
    if not id:
        return JSONResponse(await run_in_threadpool(overview, demo))
    if demo:
        raise HTTPException(409)
    try:
        after = int(req.query_params.get("after", "0"))
        limit = int(req.query_params.get("limit", "50"))
    except ValueError:
        raise HTTPException(400)
    return JSONResponse(await run_in_threadpool(job, id, req.url.path.endswith("/events"), after, limit))


routes = [Route(base, handle, methods=["GET", "POST"]), Route(base + "/jobs/{id}/rollback", handle, methods=["POST"])]
routes.extend(
    Route(base + suffix, handle) for suffix in ("/jobs/{id}", "/jobs/{id}/events", "/releases", "/releases/{version}")
)


async def publish(state, databases, page):
    for item in page["items"]:
        tag = item["updateManifest"]["releaseVersion"]
        if version(tag) > version(current):
            for database in databases:
                await notify(state, database, tag)


async def check(state):
    key = Path(config("RELEASE_PUBLIC_KEY_PATH", "/etc/" + package + "/update/release-public-key.pem"))
    if key.is_file() and not key.is_symlink():
        await publish(state, state.catalogs, await run_in_threadpool(releases))
