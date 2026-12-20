import json
import os
import re
import stat
from pathlib import Path
from uuid import uuid4

from base.common.bootstrap import is_demo, strings, text
from base.domain.accounts.session import body, identify, now
from starlette.concurrency import run_in_threadpool
from starlette.exceptions import HTTPException
from starlette.responses import JSONResponse
from starlette.routing import Route

root = Path(os.getenv("OPERATOR_TLS_STATE_DIR", "/var/lib/myscoutee-template/tls"))
host = re.compile(r"([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]([a-z0-9-]{0,61}[a-z0-9])?")
base = "/operator/configuration/tls"


def read(path):
    if path.is_symlink() or not path.is_file():
        return None
    with os.fdopen(os.open(path, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK), "rb") as f:
        meta = os.fstat(f.fileno())
        if not stat.S_ISREG(meta.st_mode) or meta.st_size > 262144:
            raise HTTPException(503)
        data = json.loads(f.read(262145))
        if not isinstance(data, dict):
            raise HTTPException(503)
        return data


def view(data, enabled):
    data = data or {}
    return {
        "capability": "AVAILABLE" if enabled else "BACKEND_UNAVAILABLE",
        "unavailableReason": None if enabled else "operator.configuration.tls.backend.unavailable",
        "enabled": bool(data.get("enabled")),
        "mode": text(data, "mode") or "AUTOMATIC",
        "autoRenew": data.get("autoRenew", enabled),
        "domain": text(data, "domain").lower(),
        "contactEmail": text(data, "contactEmail").lower(),
        "certificateConfigured": bool(data.get("certificateConfigured")),
        **{k: text(data, k) or None for k in ("certificateIssuer", "certificateExpiresAt", "updatedAt")},
    }


def queued(id):
    return {
        "jobId": id,
        "phase": "QUEUED",
        "percent": 0,
        "updatedAt": now(),
        "message": "operator.configuration.tls.job.queued",
        "configuration": None,
    }


def execute(enabled, actor, job, data, test):
    if test and (data.get("kind") not in ("DOMAIN", "CERTIFICATE") or not isinstance(data.get("configuration"), dict)):
        raise HTTPException(400)
    q = data.get("configuration") if test else data
    if q is not None and (
        q.get("mode") not in ("AUTOMATIC", "MANUAL")
        or not test
        and q.get("contactEmail")
        and not re.fullmatch(r"[^\s@]+@[^\s@]+(?<!\.)", text(q, "contactEmail"))
    ):
        raise HTTPException(400)
    if not enabled and data is None and not job:
        return view(None, False)
    if not enabled or not root.is_absolute() or root.parent == Path("/"):
        raise HTTPException(503)
    inbox = root / "inbox/requests"
    if job:
        if not re.fullmatch("tls_[a-f0-9]{32}", job):
            raise HTTPException(400)
        item = read(root / "runtime/jobs" / job / "status.json")
        if not item:
            if (inbox / (job + ".json")).is_file():
                return queued(job)
            raise HTTPException(404)
        if item.get("jobId") != job:
            raise HTTPException(503)
        result = {k: item.get(k) for k in ("jobId", "phase", "percent", "updatedAt", "message")}
        result["configuration"] = view(item["configuration"], True) if item.get("configuration") else None
        return result
    if q is None:
        return view(read(root / "runtime/configuration.json"), True)
    fields = strings(q, "mode domain contactEmail certificate privateKey")
    fields.update(enabled=q.get("enabled") is True, autoRenew=q.get("autoRenew") is True)
    domain = fields["domain"].lower()
    cert, key = fields["certificate"], fields["privateKey"]
    if (
        not actor
        or len(actor) > 160
        or re.search(r"[\n\r]", actor)
        or len(domain) > 253
        or len(fields["contactEmail"]) > 254
        or max(len(cert), len(key)) > 131072
        or test
        and not fields["enabled"]
        or fields["enabled"]
        and not host.fullmatch(domain)
    ):
        raise HTTPException(400)
    action = "TEST_" + data["kind"] if test else "APPLY"
    if fields["mode"] == "AUTOMATIC":
        if fields["enabled"] and "@" not in fields["contactEmail"]:
            raise HTTPException(400)
    else:
        if fields["autoRenew"] or bool(cert) != bool(key):
            raise HTTPException(400)
        if fields["enabled"] and action != "TEST_DOMAIN" and not cert:
            installed = view(read(root / "runtime/configuration.json"), True)
            if not (
                installed["certificateConfigured"] and installed["mode"] == "MANUAL" and installed["domain"] == domain
            ):
                raise HTTPException(400)
    id = "tls_" + uuid4().hex
    item = queued(id)
    request = {
        "schemaVersion": 1,
        "jobId": id,
        "action": action,
        "requestedAt": item["updatedAt"],
        "requestedBy": actor,
        "configuration": fields,
    }
    directory = os.open(inbox, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW)
    temp = "." + id + ".tmp"
    try:
        fd = os.open(temp, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600, dir_fd=directory)
        try:
            with os.fdopen(fd, "w") as f:
                json.dump(request, f)
                f.flush()
                os.fsync(f.fileno())
            os.rename(temp, id + ".json", src_dir_fd=directory, dst_dir_fd=directory)
            os.fsync(directory)
        finally:
            try:
                os.unlink(temp, dir_fd=directory)
            except FileNotFoundError:
                pass
    finally:
        os.close(directory)
    return item


async def handle(req):
    u = await identify(req)
    if not u["operator"]:
        raise HTTPException(403)
    enabled = not is_demo(req) and os.getenv("OPERATOR_TLS_ENABLED", "").lower() == "true"
    data = await body(req) if req.method in ("POST", "PUT") else None
    try:
        result = await run_in_threadpool(
            execute, enabled, u["userId"], req.path_params.get("job"), data, req.method == "POST"
        )
    except (OSError, ValueError):
        raise HTTPException(503)
    return JSONResponse(result, status_code=202 if data is not None else 200)


routes = [
    Route(base, handle, methods=["GET", "PUT"]),
    Route(base + "/jobs/{job}", handle),
    Route(base + "/tests", handle, methods=["POST"]),
]
