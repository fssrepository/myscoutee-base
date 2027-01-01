import json
import re

from base.common.bootstrap import db, is_demo, strings, text
from base.domain.accounts.session import body, identify
from pymongo.errors import PyMongoError
from starlette.exceptions import HTTPException
from starlette.responses import JSONResponse, Response
from starlette.routing import Route

from .credentials import unseal
from .firebase import change
from .update import save, social_links, valid_privacy_contact

# Stable 1.x deployment schemas starting at 1.6.0.
deployment_schema = re.compile(r"1\.(?:[6-9]|[1-9][0-9]+)\.(?:0|[1-9][0-9]*)")
kinds = ("authentication", "messaging")


def firebase_view(f):
    public = f.get("publicClient")
    client = {
        **strings(
            public if isinstance(public, dict) else {},
            "apiKey authDomain storageBucket messagingSenderId appId measurementId vapidKey",
        ),
        "projectId": text(f, "projectId"),
        "revision": f.get("revision") or 0,
    }
    ready = all(client[k] for k in ("projectId", "apiKey", "authDomain", "messagingSenderId", "appId", "vapidKey"))
    state = {
        "projectId": client["projectId"],
        "publicConfiguration": client,
        "active": f.get("active") is True,
        "activatedAt": f.get("activatedAt") or None,
    }
    for kind in kinds:
        configured = f.get(kind + "CredentialEnvelope") is not None
        state[kind + "CredentialConfigured"] = configured
        state[kind + "TestedAt"] = f.get(kind + "TestedAt") or None
        ready = ready and configured and f.get(kind + "TestedRevision") == client["revision"]
    return {**state, "readyToActivate": ready}


def views(doc):
    brand, firebase, privacy = doc.get("branding"), doc.get("firebase"), doc.get("privacyContact")
    if (
        doc.get("version") is None or doc.get("integration") is None
        or not isinstance(brand, dict) or brand.get("logoUrl") is None
        or not isinstance(firebase, dict) or firebase.get("projectId") is None
        or not isinstance(privacy, dict) or not isinstance(doc.get("socialLinks"), list)
    ):
        raise HTTPException(503)
    branding = strings(brand, "productName homeLabel logoUrl")
    index, revision = brand.get("logoCharacterIndex", 0), brand.get("revision")
    fb_revision = firebase.get("revision", 0)
    if (
        not isinstance(index, int) or not -1 <= index < len(branding["productName"])
        or not isinstance(revision, int) or revision < 0
        or not isinstance(fb_revision, int) or fb_revision < 0
    ):
        raise HTTPException(503)
    contact = strings(privacy, "dataControllerName privacyContactEmail")
    owner, mail = contact["dataControllerName"], contact["privacyContactEmail"]
    if (
        any(privacy.get(key) not in (None, value) for key, value in contact.items())
        or not valid_privacy_contact(owner, mail)
    ):
        raise HTTPException(503)
    contact["configured"] = bool(owner)
    try:
        links = social_links(doc["socialLinks"], stored=True)
    except HTTPException as error:
        raise HTTPException(503) from error
    branding.update(logoCharacterIndex=index, revision=revision, socialLinks=links)
    fb = firebase_view(firebase)
    if not branding["productName"] or not branding["homeLabel"] or fb["active"] and not fb["readyToActivate"]:
        raise HTTPException(503)
    return branding, contact, fb


def landing(raw):
    if not raw:
        return {}
    try:
        entry = json.loads(raw)
    except (ValueError, RecursionError):
        return {}
    if not isinstance(entry, dict):
        return {}
    selected = entry.get("defaultWorkspaceType")
    available = entry.get("availableWorkspaceTypes")
    if not isinstance(available, list) or not all(isinstance(item, str) for item in available) or selected not in available:
        return {}
    return {"defaultWorkspaceType": selected, "availableWorkspaceTypes": available}


async def configuration(req):
    client = req.url.path.endswith("/firebase-config")
    headers = {"Cache-Control": "no-store", "Pragma": "no-cache"} if client else {}
    try:
        return await read_configuration(req, client, headers)
    except HTTPException as error:
        if client:
            error.headers = headers
        raise


async def read_configuration(req, client, headers):
    operator = req.url.path.startswith("/operator/")
    if operator and not (await identify(req))["operator"]:
        raise HTTPException(403)
    if client and is_demo(req):
        return Response(status_code=204, headers=headers)
    database = db(req)
    try:
        doc = await database.deploymentConfigurations.find_one({"_id": "deployment-configuration"})
    except PyMongoError as error:
        raise HTTPException(503) from error
    schema = doc.get("schemaVersion") if doc else None
    if not isinstance(schema, str) or not deployment_schema.fullmatch(schema):
        raise HTTPException(503)
    if req.method == "POST":
        result = await change(req, doc, firebase_view)
        if result is not None:
            return JSONResponse(result)
    if req.method == "PUT":
        await save(database, req.app.state.catalogs[database], doc, await body(req))
    brand, contact, fb = views(doc)
    if client:
        if not fb["active"]:
            return Response(status_code=204, headers=headers)
        for k in kinds:
            unseal("firebase-" + k + "-credential", doc["firebase"][k + "CredentialEnvelope"])
        return JSONResponse(fb["publicConfiguration"], headers=headers)
    if operator:
        settings = await req.app.state.catalogs[database].settings()
        return JSONResponse(
            {
                "capability": "AVAILABLE",
                "unavailableReason": None,
                "adminEmails": settings.get("adminEmails") or [],
                "branding": brand,
                "privacyContact": contact,
                "socialLinks": brand["socialLinks"],
                "integration": {"publicBaseUrl": (doc.get("integration") or {}).get("publicBaseUrl") or None},
                "firebase": fb,
                "updatedAt": doc.get("updatedAt") or None,
            }
        )
    if isinstance(doc.get("interfaceModeSwitchEnabled"), bool):
        brand["interfaceModeSwitchEnabled"] = doc["interfaceModeSwitchEnabled"]
    return JSONResponse(
        {
            **brand,
            "privacyContact": contact,
            "firebaseMessagingConfigured": fb["messagingCredentialConfigured"],
            **landing(req.headers.get("x-myscoutee-landing")),
        },
        headers={"Cache-Control": "no-store", "Vary": "User-Agent"},
    )


routes = [
    Route("/operator/configuration/tests", configuration, methods=["POST"]),
    Route("/operator/configuration/firebase/activate", configuration, methods=["POST"]),
] + [
    Route(path, configuration, methods=["GET", "PUT"] if path.startswith("/operator/") else ["GET"])
    for path in ("/deployment/configuration", "/deployment/configuration/firebase-config", "/operator/configuration")
]
