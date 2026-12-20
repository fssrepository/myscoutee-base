import asyncio
import os
import re
import time
from functools import lru_cache
from urllib.parse import quote
from uuid import uuid4

import boto3
from base.common.bootstrap import db, is_demo, prod, text
from base.domain.access.policy import authorize
from base.domain.accounts.session import body, identify
from base.domain.chat.chats import require
from botocore.config import Config
from botocore.exceptions import ClientError
from starlette.exceptions import HTTPException
from starlette.responses import JSONResponse, RedirectResponse, Response
from starlette.routing import Route

from .images import convert, download
from .session import viewer

public = tuple(
    [
        "public/demo/",
        "public/branding/",
        "images/demo-profiles/",
        "images/demo-assets/",
        "images/demo-events/",
        "images/system/",
        "payment-cards/",
        "seeded-help/",
    ]
)
allowed = {
    "images": ["image/jpeg", "image/png", "image/webp", "image/gif"],
    "documents": [
        "application/pdf",
        "text/plain",
        "text/csv",
        "application/msword",
        "application/vnd.ms-excel",
        "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
        "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
        "application/vnd.oasis.opendocument.text",
        "application/vnd.oasis.opendocument.spreadsheet",
    ],
    "audio": ["audio/mpeg", "audio/mp4", "audio/aac", "audio/ogg", "audio/webm", "audio/wav", "audio/x-wav"],
}
bucket = os.getenv("MEDIA_BUCKET", "myscoutee-media")
max_bytes = 10 << 20


@lru_cache(maxsize=1)
def storage():
    default = "" if prod else "minioadmin"
    user = os.getenv("MEDIA_OBJECT_STORE_ACCESS_KEY") or os.getenv("MINIO_ROOT_USER") or default
    secret = os.getenv("MEDIA_OBJECT_STORE_SECRET_KEY") or os.getenv("MINIO_ROOT_PASSWORD") or default
    if not user or not secret or os.getenv("MEDIA_ENABLED", "").lower() == "false":
        raise HTTPException(503)
    endpoint = os.getenv("MEDIA_OBJECT_STORE_ENDPOINT") or ("http://minio:9000" if prod else "http://localhost:9000")
    path = os.getenv("MEDIA_OBJECT_STORE_PATH_STYLE", "true").lower() != "false"
    return boto3.client(
        "s3",
        endpoint_url=endpoint,
        region_name=os.getenv("MEDIA_OBJECT_STORE_REGION", "eu-central-1"),
        aws_access_key_id=user,
        aws_secret_access_key=secret,
        config=Config(s3={"addressing_style": "path" if path else "virtual"}),
    )


def segment(value):
    return re.sub(r"[^a-zA-Z0-9._-]+", "-", value).strip("-")


def validate(key):
    if (
        not key.strip()
        or len(key) > 2048
        or re.search(r"[\x00-\x1f\x7f\\]", key)
        or any(p in ("", ".", "..") for p in key.split("/"))
    ):
        raise HTTPException(400)


def url(key):
    return ("/media/public?key=" if key.startswith(public) else "/api/media/private?key=") + quote(key)


async def visible(database, user, key):
    if key.startswith(public):
        return True
    parts = key.removeprefix("private/").split("/")
    if len(parts) < 4 or parts[0] not in allowed:
        return False
    kind, owner, entity = parts[:3]
    uid = user["userId"]
    if owner == segment(uid):
        return True
    if kind == "images" and entity in (owner, "profile-onboarding"):
        row = await database.users.find_one({"userId": owner}, {"profileStatus": 1})
        status = text(row or {}, "profileStatus").lower()
        if status != "friends only":
            return status == "public"
        a, b = sorted((owner, uid), key=lambda s: s.encode("utf-16-be"))
        return (
            await database.userFriendships.find_one(
                {"_id": str(len(a.encode("utf-16-le")) // 2) + ":" + a + b}, {"_id": 1}
            )
            is not None
        )
    keys = {key}
    if kind == "images":
        keys.update(key.rsplit("/", 1)[0] + "/" + k for k in ("original", "small.webp", "medium.webp", "large.webp"))
    refs = [
        prefix + quote(k)
        for k in keys
        for prefix in ("/api/media/private?key=", "/media/private?key=", "/media/public?key=", "/api/media/public?key=")
    ]
    query = {
        "deletedAtIso": {"$in": ["", None]},
        "$or": [{"attachments." + name: {"$in": refs}} for name in ("url", "previewUrl")],
    }
    seen = set()
    async for msg in database.chatMessages.find(query, {"chatId": 1}):
        cid = msg.get("chatId")
        if not cid or cid in seen:
            continue
        seen.add(cid)
        try:
            await require(database, user, cid)
            return True
        except HTTPException as error:
            if error.status_code != 404:
                raise
    return False


def load(key):
    try:
        obj = storage().get_object(Bucket=bucket, Key=key)
        with obj["Body"] as stream:
            return stream.read(), obj.get("ContentType") or "application/octet-stream"
    except ClientError as error:
        raise HTTPException(404 if error.response["ResponseMetadata"]["HTTPStatusCode"] == 404 else 503)


async def read(req):
    private = req.url.path.endswith("/private")
    if private:
        database, user = await viewer(req)
    key = req.query_params.get("key", "")
    validate(key)
    if not private and not key.startswith(public):
        return RedirectResponse(url(key))
    if private and not await visible(database, user, key):
        raise HTTPException(403)
    if private:
        await authorize(database, "media.read", user["userId"], user["userId"], key, actorCanReadMedia=True)
    data, mime = await asyncio.to_thread(load, key)
    headers = {"Cache-Control": "no-store, private" if private else "max-age=31536000, public", "Content-Type": mime}
    if key.startswith("private/documents/"):
        headers["Content-Disposition"] = "attachment"
    return Response(data, headers=headers)


def store(prefix, kind, name, mime, data):
    client = storage()

    def put(key, mime, data):
        client.put_object(Bucket=bucket, Key=key, Body=data, ContentType=mime)
        return url(key)

    if kind != "images":
        ext = os.path.splitext(name)[1].lower()
        key = prefix + (ext if re.fullmatch(r"\.[a-z0-9]{1,10}", ext) else "")
        return {"uploaded": True, "url": put(key, mime, data)}
    variants = convert(data, mime)
    stored = {}
    try:
        stored["originalUrl"] = put(prefix + "/original", mime, data)
        for label, content in variants.items():
            stored[label + "Url"] = put(prefix + "/" + label + ".webp", "image/webp", content)
    except Exception:
        for label in stored:
            name = label.removesuffix("Url")
            client.delete_object(Bucket=bucket, Key=prefix + "/" + name + ("" if name == "original" else ".webp"))
        raise
    return {"uploaded": True, "url": stored["largeUrl"], "imageUrl": stored["largeUrl"], "imageSet": stored, **stored}


async def upload(req):
    user = await identify(req)
    imported = req.url.path.endswith("/import")
    kind = "images" if imported else req.url.path.split("/")[-1]
    if int(req.headers.get("content-length", "0")) > max_bytes:
        raise HTTPException(413)
    if imported:
        fields = await body(req)
    else:
        async with req.form(max_files=1, max_fields=16, max_part_size=max_bytes) as form:
            fields = form
            part = form.get(kind.removesuffix("s"))
            if not getattr(part, "filename", None):
                raise HTTPException(400)
            data, mime, name = await part.read(max_bytes + 1), part.content_type or "", part.filename
    owner, entity = text(fields, "ownerId"), text(fields, "entityId")
    if not owner or kind == "documents" and not entity:
        raise HTTPException(400)
    if owner != user["userId"] and (kind == "documents" or not is_demo(req)):
        raise HTTPException(403)
    if kind == "documents" or not is_demo(req):
        await authorize(db(req), "user.media.import" if imported else "user.media.upload", user["userId"], owner, owner)
    namespace = "private"
    if kind != "documents":
        if is_demo(req):
            namespace = "public/demo"
        elif entity == "deployment-branding-logo" and user["operator"]:
            namespace = "public/branding"
    prefix = "/".join(
        [
            namespace,
            kind,
            segment(owner),
            segment(entity) or "shared",
            str(int(time.time() * 1000)) + "-" + str(uuid4()),
        ]
    )
    validate(prefix)
    if imported:
        result = await asyncio.to_thread(download, text(fields, "imageUrl"))
        if not result:
            return JSONResponse(
                {
                    "uploaded": False,
                    **dict.fromkeys("url imageUrl imageSet originalUrl smallUrl mediumUrl largeUrl".split()),
                }
            )
        data, mime, name = result
    mime = mime.split(";")[0].lower()
    if not data or len(data) > max_bytes or mime not in allowed[kind]:
        raise HTTPException(400 if kind == "documents" else 503)
    try:
        return JSONResponse(await asyncio.to_thread(store, prefix, kind, name, mime, data))
    except (ValueError, ClientError):
        raise HTTPException(503)


routes = [Route("/media/" + scope, read) for scope in ("public", "private")] + [
    Route("/media/" + kind, upload, methods=["POST"]) for kind in (*allowed, "images/import")
]
