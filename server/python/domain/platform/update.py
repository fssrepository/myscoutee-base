import re
from urllib.parse import urlsplit

from base.common.bootstrap import text
from base.domain.accounts.session import now
from pymongo import ReturnDocument
from starlette.exceptions import HTTPException

from .credentials import seal


def field(data, k, maximum):
    value = data.get(k) or ""
    if not isinstance(value, str) or len(value) > maximum or re.search(r"[\x00-\x1f\x7f-\x9f]", value.strip()):
        raise HTTPException(400)
    return value.strip()


def endpoint(value, local=False):
    try:
        parts = urlsplit(value)
        if not parts.hostname or parts.username is not None or "\\" in value or " " in value:
            raise ValueError()
        if parts.scheme != "https" and not (
            local and parts.scheme == "http" and parts.hostname in ("localhost", "127.0.0.1", "::1")
        ):
            raise ValueError()
        if local and ("?" in value or "#" in value or ".." in parts.path):
            raise ValueError()
        return (parts.hostname, parts.port or 443, parts.path, parts.query, parts.fragment)
    except ValueError:
        raise HTTPException(400)


def update_firebase(f, source):
    changed = False
    for key, limit in {
        "projectId": 160,
        "apiKey": 256,
        "authDomain": 253,
        "storageBucket": 512,
        "messagingSenderId": 64,
        "appId": 256,
        "measurementId": 64,
        "vapidKey": 512,
    }.items():
        if source.get(key) is None:
            continue
        value = field(source, key, limit)
        if key == "authDomain" and value:
            if not re.fullmatch(
                r"[a-zA-Z0-9](?:[a-zA-Z0-9-]*[a-zA-Z0-9])?(?:\.[a-zA-Z0-9](?:[a-zA-Z0-9-]*[a-zA-Z0-9])?)*\.?", value
            ):
                raise HTTPException(400)
            value = value.lower()
        target = f if key == "projectId" else f.setdefault("publicClient", {})
        if target.get(key) != value:
            target[key] = value
            changed = True
    for kind in ("authentication", "messaging"):
        raw = source.get(kind + "Credential") or ""
        if not isinstance(raw, str) or len(raw) > 65536:
            raise HTTPException(400)
        if raw.strip():
            f[kind + "CredentialEnvelope"] = seal("firebase-" + kind + "-credential", raw.strip())
            changed = True
    if changed:
        f.update(active=False, revision=(f.get("revision") or 0) + 1, activatedAt=None)
        for k in ("authentication", "messaging"):
            f[k + "TestedRevision"] = f[k + "TestedAt"] = None


def valid_privacy_contact(owner, mail):
    return (
        bool(owner) == bool(mail) and len(owner) <= 160 and len(mail.encode()) <= 254
        and not re.search(r"[\x00-\x1f\x7f-\x9f]", owner + mail)
        and (not mail or (mail == mail.lower() and re.fullmatch(r"[^\s@]+@[^\s@][^\s@.]*\.[^\s@]+", mail) is not None))
    )


def social_links(links, *, stored=False):
    social = []
    urls = set()
    providers = set()
    for raw in links:
        if not isinstance(raw, dict):
            raise HTTPException(400)
        item = {
            k: field(raw, k, limit) or None
            for k, limit in zip(("provider", "label", "url", "icon", "handle"), (32, 80, 2048, 64, 80))
        }
        if not item["provider"] or not item["label"] or not item["url"]:
            raise HTTPException(400)
        item["provider"] = item["provider"].lower()
        if not re.fullmatch(r"[a-z0-9][a-z0-9._-]*", item["provider"]):
            raise HTTPException(400)
        if not stored and item in social:
            continue
        url = endpoint(item["url"])
        if stored:
            url = item["url"]
        if url in urls or item["provider"] in providers:
            raise HTTPException(400)
        providers.add(item["provider"])
        urls.add(url)
        social.append(item)
    return social


async def save(database, catalog, doc, data):
    admins, links, b = data.get("adminEmails"), data.get("socialLinks"), data.get("branding")
    if (
        not isinstance(admins, list)
        or len(admins) > 32
        or not isinstance(links, list)
        or len(links) > 12
        or not isinstance(b, dict)
    ):
        raise HTTPException(400)
    if any(not isinstance(a, str) or len(a) > 254 or not re.fullmatch(r"[^\s@]+@[^\s@]+", a.strip()) for a in admins):
        raise HTTPException(400)
    admins = list(dict.fromkeys(a.strip().lower() for a in admins))
    social = social_links(links)
    name, index, logo = field(b, "productName", 80), b.get("logoCharacterIndex", 0), field(b, "logoUrl", 2048)
    if (
        not name
        or type(index) != int
        or not -1 <= index < len(name)
        or not isinstance(b.get("logoUrl"), str)
        or len(text(b, "homeLabel")) > 120
    ):
        raise HTTPException(400)
    if logo not in ("", "assets/logo/heart.webp", "assets/logo/heart.png") and not re.fullmatch(
        r"/media/public\?(?:[^ #\\]*&)?key=[^ #\\]+", logo
    ):
        raise HTTPException(400)
    branding = doc["branding"].copy()
    branding.update(productName=name, logoCharacterIndex=index, logoUrl=logo, revision=branding["revision"] + 1)
    changes = {"branding": branding, "updatedAt": now(), "socialLinks": social}
    if (contact := data.get("privacyContact")) is not None:
        if not isinstance(contact, dict):
            raise HTTPException(400)
        owner, mail = field(contact, "dataControllerName", 160), field(contact, "privacyContactEmail", 254).lower()
        if not valid_privacy_contact(owner, mail):
            raise HTTPException(400)
        changes["privacyContact"] = {"dataControllerName": owner, "privacyContactEmail": mail}
    if (integration := data.get("integration")) is not None:
        if not isinstance(integration, dict):
            raise HTTPException(400)
        value = field(integration, "publicBaseUrl", 2048)
        if value:
            endpoint(value, True)
        changes["integration"] = {"publicBaseUrl": value.rstrip("/")}
    if (firebase := data.get("firebase")) is not None:
        if not isinstance(firebase, dict):
            raise HTTPException(400)
        update_firebase(doc["firebase"], firebase)
        changes["firebase"] = doc["firebase"]
    if not (
        await database.deploymentConfigurations.update_one(
            {"_id": doc["_id"], "version": doc["version"]}, {"$set": changes, "$inc": {"version": 1}}
        )
    ).matched_count:
        raise HTTPException(409)
    doc.update(changes)
    settings = await database.appSettings.find_one_and_update(
        {"settingsKey": "global"},
        {"$set": {"adminAccessEnabled": True, "adminEmails": admins, "updatedDate": changes["updatedAt"]}},
        return_document=ReturnDocument.AFTER,
    )
    if not settings:
        raise HTTPException(503)
    catalog.entries["settings"] = settings
