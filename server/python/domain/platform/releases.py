"""Signed operator releases and the local package worker's state files."""

import base64
import hashlib
import json
import os
import re
import ssl
import stat
from datetime import datetime
from pathlib import Path
from urllib.parse import urljoin, urlsplit

import httpx
from base.domain.accounts.session import now
from cryptography.exceptions import InvalidSignature
from cryptography.hazmat.primitives import serialization
from cryptography.hazmat.primitives.asymmetric.ed25519 import Ed25519PublicKey
from starlette.exceptions import HTTPException

spec = json.loads((Path(__file__).resolve().parents[3] / "resources/platform/update.json").read_text())
package = spec["package"]


def config(name, default=""):
    return os.getenv("OPERATOR_UPDATE_" + name, default)


def flag(name):
    return config(name).lower() == "true"


root = Path(config("STATE_DIR", "/var/lib/" + package + "/update"))
current = os.getenv("MYSCOUTEE_VERSION", "1.6.0")
job_id = re.compile("upd_[0-9a-f]{32}")


def version(s):
    if (
        not isinstance(s, str)
        or not re.fullmatch(r"(?:0|[1-9]\d*)(?:\.(?:0|[1-9]\d*)){2}(?:-qa\.[1-9]\d*)?", s)
        or len(s) > 128
    ):
        raise ValueError()
    v, _, qa = s.partition("-qa.")
    return (*map(int, v.split(".")), not qa, int(qa or 0))


def directory(path):
    if not path.is_absolute():
        raise HTTPException(500)
    try:
        mode = path.lstat().st_mode
    except FileNotFoundError:
        return False
    if not stat.S_ISDIR(mode):
        raise HTTPException(500)
    return True


def read(path, limit=65536):
    try:
        if not directory(path.parent):
            return None
        with os.fdopen(os.open(path, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK), "rb") as f:
            if not stat.S_ISREG(os.fstat(f.fileno()).st_mode):
                return None
            raw = f.read(limit + 1)
            if len(raw) > limit:
                raise ValueError()
            return raw
    except FileNotFoundError:
        return None


def decode(raw, id):
    data = json.loads(raw)
    if (
        not isinstance(data, dict)
        or data.get("schemaVersion") != 1
        or data.get("jobId") != id
        or not data.get("phase")
        or not 0 <= data["percent"] <= 100
    ):
        raise ValueError()
    return {k: data.get(k) for k in spec["statusFields"]}


def status(area, id):
    if not directory(root / area):
        return None
    data = read(root / area / id / "status.json")
    return decode(data, id) if data is not None else None


def recovery():
    try:
        data = json.loads(read(root / "runtime/recovery.json", 4096) or "{}")
        if (
            data.get("fromVersion") != current
            or not job_id.fullmatch(data["jobId"])
            or not re.fullmatch("sha256:[0-9a-f]{64}", data["artifactSha256"])
        ):
            return None
        version(data["targetVersion"])
        return {k: data[k] for k in ("jobId", "fromVersion", "targetVersion", "artifactSha256")}
    except (ValueError, TypeError, KeyError, OSError):
        return None


def jobs(area):
    folder = root / area
    if directory(folder):
        for i, path in enumerate(folder.iterdir()):
            if i >= 10000:
                raise HTTPException(500)
            if job_id.fullmatch(path.name) and not path.is_symlink() and path.is_dir():
                yield path.name


def overview(demo):
    result = dict(enabled=not demo and flag("ENABLED"), currentVersion=current, latestJob=None, rollback=None)
    if demo or not directory(root):
        return result
    rows = {}
    for area in ("staging", "jobs"):
        for id in jobs(area):
            try:
                row = status(area, id)
                if row:
                    dates = tuple(datetime.fromisoformat(row[k]).timestamp() for k in ("updatedAt", "requestedAt"))
                    rows[id] = ((*dates, area == "jobs", id), row)
            except (OSError, ValueError, TypeError, KeyError):
                continue
    result.update(latestJob=max(rows.values())[1] if rows else None, rollback=recovery())
    return result


def job(id, events, after, limit):
    if not job_id.fullmatch(id) or after < 0 or not 1 <= limit <= 100:
        raise HTTPException(400)
    if not directory(root):
        raise HTTPException(404)
    row = status("jobs", id)
    if not row:
        row = status("staging", id)
        rejected = root / "requests/rejected"
        if (
            directory(root / "requests")
            and directory(rejected)
            and any(p.name.endswith("-" + id + ".json") for p in rejected.iterdir())
        ):
            row = dict(
                row or {},
                schemaVersion=1,
                jobId=id,
                phase="REJECTED",
                message=spec["messages"]["REJECTED"],
                updatedAt=now(),
                percent=100,
                monitorToken=None,
                backupPath=None,
            )
    if not row:
        raise HTTPException(404)
    if not events:
        return row
    count = 0
    last = None
    items = []

    def add(data):
        nonlocal count, last
        last = data
        count += 1
        if after < count <= after + limit:
            items.append({"sequence": count, "status": data})

    for area in ("staging", "jobs"):
        if not directory(root / area):
            continue
        for i, line in enumerate((read(root / area / id / "events.ndjson", 16 << 20) or b"").splitlines()):
            if i >= 10000:
                raise HTTPException(500)
            if line.strip():
                try:
                    add(decode(line, id))
                except (ValueError, TypeError, KeyError):
                    break
    if not last or any(row[k] != last[k] for k in ("phase", "percent", "updatedAt")):
        add(row)
    return dict(items=items, nextAfter=min(after + len(items), count), terminal=row["phase"] in spec["terminal"])


def digest(data):
    return hashlib.sha256(data).hexdigest()


def canonical(prefix, data, fields):
    lines = [prefix]
    for k in fields:
        value = data.get(k) if data.get(k) is not None else ""
        if isinstance(value, bool):
            value = str(value).lower()
        if type(value) not in (int, str) or "\n" in str(value) or "\r" in str(value):
            raise ValueError()
        lines.append(str(value))
    return ("\n".join(lines) + "\n").encode()


def verify(signed):
    if set(signed) != {"schemaVersion", "manifestBase64", "signature"} or signed["schemaVersion"] != 1:
        raise ValueError()
    path = Path(config("RELEASE_PUBLIC_KEY_PATH", "/etc/" + package + "/update/release-public-key.pem"))
    key = read(path, 4096)
    if not key:
        raise HTTPException(428)
    public = (
        serialization.load_pem_public_key(key)
        if key.strip().startswith(b"-----")
        else serialization.load_der_public_key(key)
    )
    if not isinstance(public, Ed25519PublicKey):
        raise ValueError()
    spki = public.public_bytes(serialization.Encoding.DER, serialization.PublicFormat.SubjectPublicKeyInfo)
    raw = base64.b64decode(signed["manifestBase64"], validate=True)
    public.verify(base64.b64decode(signed["signature"], validate=True), b"myscoutee-update-catalog-v1\n" + raw)
    m = json.loads(raw)
    if (
        m["manifest_version"] != "1"
        or m["status"] != "AVAILABLE"
        or m["backup_required"] is not False
        or m["package_signing_key_id"] != "pkey_" + digest(spki)[:32]
    ):
        raise ValueError()
    if (
        type(m["artifact_size_bytes"]) != int
        or not 1 <= m["artifact_size_bytes"] <= int(config("MAX_ARTIFACT_BYTES", "4294967296"))
        or type(m["expected_downtime_seconds"]) != int
        or m["expected_downtime_seconds"] < 0
    ):
        raise ValueError()
    if not re.fullmatch(r"[a-z][a-z0-9._-]{0,31}", m["channel"]) or not re.fullmatch(
        r"sha256:[a-f0-9]{64}", m["artifact_sha256"]
    ):
        raise ValueError()
    if version(m["minimum_compatible_version"]) > version(m["maximum_compatible_version"]) or not m[
        "published_at"
    ].endswith("Z"):
        raise ValueError()
    datetime.fromisoformat(m["published_at"])
    public.verify(
        base64.b64decode(m["package_signature"], validate=True),
        canonical("myscoutee-release-package-v1", m, spec["packageFields"]),
    )
    fingerprint = digest(canonical("myscoutee-registry-update-manifest-v1", m, spec["manifestFields"]))
    view = {
        re.sub(r"_([a-z])", lambda x: x[1].upper(), k): m[k] if m.get(k) is not None else ""
        for k in spec["manifestFields"]
    }
    view.update(packageSigningKeyConfigured=True, packageSigningKeyMatches=True, packageSignatureVerified=True)
    return dict(
        sequence=1,
        announcementId="ann_" + fingerprint[:32],
        kind="UPDATE",
        severity="NOTICE",
        publishedAt=m["published_at"],
        expiresAt=None,
        titleKey=None,
        bodyKey=None,
        localizations=[],
        links=[],
        announcementHash="sha256:" + fingerprint,
        updateManifestHash="sha256:" + fingerprint,
        updateManifest=view,
    )


api = config("RELEASE_API_ORIGIN", "https://api.github.com").rstrip("/")
download = config("RELEASE_DOWNLOAD_ORIGIN", "https://github.com").rstrip("/")
repo = config("GITHUB_REPOSITORY", "fssrepository/" + package)


def fetch(url, limit, write=None):
    if not all(re.fullmatch(r"https://[a-zA-Z0-9.-]+(?::[1-9]\d*)?", v) for v in (api, download)):
        raise ValueError()
    allowed = {api, download} if not write else {download}
    if download == "https://github.com":
        allowed.update({"https://release-assets.githubusercontent.com", "https://objects.githubusercontent.com"})
    with httpx.Client(
        timeout=1800 if write else 30,
        verify=ssl.create_default_context(cafile=config("TLS_CA_CERTIFICATE") or None),
        trust_env=False,
    ) as client:
        for _ in range(6):
            u = urlsplit(url)
            if u.fragment or u.username or u.password or u.scheme + "://" + u.netloc not in allowed:
                raise ValueError()
            with client.stream(
                "GET",
                url,
                headers={
                    "Accept": "application/octet-stream, application/vnd.github+json",
                    "Accept-Encoding": "identity",
                },
            ) as res:
                if res.is_redirect:
                    url = urljoin(url, res.headers["location"])
                    continue
                if res.status_code != 200:
                    raise ValueError()
                data = bytearray()
                size = 0
                for chunk in res.iter_bytes():
                    size += len(chunk)
                    if size > limit:
                        raise ValueError()
                    if write:
                        write(chunk)
                    else:
                        data.extend(chunk)
                if write:
                    return size
                return json.loads(data)
    raise ValueError()


def releases(exact=None):
    if not re.fullmatch(r"[\w.-]+/[\w.-]+", repo):
        raise HTTPException(503)
    try:
        if exact:
            version(exact)
    except ValueError:
        raise HTTPException(400)
    try:
        rows = fetch(api + "/repos/" + repo + "/releases?per_page=100", 2 << 20)
        options = []
        for row in rows:
            tag = row["tag_name"].removeprefix("v")
            if row["draft"] or row["prerelease"] and not flag("INCLUDE_PRERELEASES") or exact and tag != exact:
                continue
            if any(
                re.fullmatch(re.escape(package + "_" + tag + "-python_") + r"[a-z0-9][a-z0-9-]{0,31}\.deb", a["name"])
                for a in row["assets"]
            ):
                options.append((version(tag), row))
        if not options:
            if exact:
                raise HTTPException(409)
            return dict(checkedAt=now(), items=[])
        row = max(options, key=lambda e: e[0])[1]
        tag = row["tag_name"]
        pre = download + "/" + repo + "/releases/download/" + tag + "/"
        name = "myscoutee-update-python.json"
        files = [a["browser_download_url"] for a in row["assets"] if a["name"] == name]
        if not files:
            raise HTTPException(412)
        if files != [pre + name]:
            raise ValueError()
        item = verify(fetch(files[0], 256 << 10))
        m = item["updateManifest"]
        v = tag.removeprefix("v")
        if v != m["releaseVersion"] or not any(
            a["browser_download_url"] == m["artifactUrl"] == pre + a["name"]
            and a["size"] == m["artifactSizeBytes"]
            and re.fullmatch(re.escape(package + "_" + v + "-python_") + r"[a-z0-9][a-z0-9-]{0,31}\.deb", a["name"])
            for a in row["assets"]
        ):
            raise ValueError()
        return item if exact else dict(checkedAt=now(), items=[item])
    except (InvalidSignature, httpx.HTTPError, OSError, ValueError, TypeError, AttributeError, KeyError):
        raise HTTPException(502)
