import re

from base.common.bootstrap import db, strings, text
from starlette.responses import JSONResponse
from starlette.routing import Route

languages = {"en": "English", "hu": "Magyar"}
icons = {"terms": "rule", "privacy": "policy", "explanation": "tips_and_updates", "help": "help_outline"}
wide = set(
    "affinity-network activity-event-entry activity-event-actions activity-event-hosting activity-chat-message-window contacts-list contacts-card contacts-private-methods assets-entry assets-card assets-editor assets-requests assets-scope event-editor-main event-editor-subevents".split()
)


def language(req, accept=None):
    if accept is None:
        accept = req.headers.get("accept-language", "")
    for value in [req.query_params.get("lang", ""), *accept.split(",")]:
        lang = re.split("[;-]", value.strip().lower(), 1)[0]
        if lang in languages:
            return lang
    return "en"


def section(s, kind):
    span = text(s, "panelSpan").lower()
    if span in ("wide", "double", "two", "2", "span-2"):
        span = "span-2"
    elif span in ("full", "row", "all", "3", "span-3"):
        span = "span-3"
    elif span not in ("compact", "single", "one", "1", "span-1") and text(s, "id") in wide:
        span = "span-2"
    else:
        span = "span-1"
    images = dict.fromkeys(v.strip() for v in s.get("imageUrls") or [] if v and v.strip())
    return {
        **strings(s, "id blurb contentHtml"),
        "icon": text(s, "icon") or icons[kind],
        "title": text(s, "title") or kind.capitalize() + " section",
        "imageUrls": list(images)[:8],
        "panelSpan": span,
        "optional": kind == "privacy" and s.get("optional") is True,
        "guideStepId": text(s, "guideStepId") if kind == "explanation" else None,
    }


def revision(doc, kind, lang, key):
    version = doc.get("version") or 0
    color = text(doc, "headerColor")
    return {
        "id": str(doc["_id"]),
        "documentKind": kind,
        "contextKey": key,
        "lang": lang,
        "languageLabel": languages[lang],
        "version": version,
        "title": text(doc, "title") or f"{kind.capitalize()} revision v{version}",
        **strings(doc, "summary description"),
        "headerColor": color if color in ("blue", "green", "rose", "violet", "slate") else "amber",
        "presentation": "tour" if kind == "explanation" and doc.get("presentation") == "tour" else "document",
        "sections": [section(s, kind) for s in doc.get("sections") or []],
        "active": doc.get("active") is True,
        "isSystem": doc.get("isSystem") is True,
        "createdAtIso": text(doc, "createdDate"),
        "createdByUserId": text(doc, "createdUser"),
        "updatedAtIso": text(doc, "updatedDate"),
        "updatedByUserId": text(doc, "updatedUser"),
    }


async def active(req):
    kind = req.url.path.split("/")[1]
    lang, database = language(req), db(req)
    query = {"baseGroupId": None, "documentType": kind, "active": True, "lang": lang}
    result = {"activeRevision": None, "revisions": [], "auditTrail": [], "availableLanguages": [], "guideFields": []}
    key = ""
    if kind == "explanation":
        key = req.query_params.get("contextKey", "").strip()
        if not key:
            return JSONResponse(result)
        query["contextKey"] = key
        fields = {"_id": 0, "id": 1, "screenKey": 1, "group": 1, "i18nKey": 1, "order": 1}
        result["guideFields"] = (
            await database.helpCenterGuideFields.find({"screenKey": key}, fields).sort("order").to_list()
        )
    doc = await database.helpCenterRevisions.find_one(query, sort=[("version", -1)])
    if doc:
        result["activeRevision"] = revision(doc, kind, lang, key)
        result["revisions"].append(result["activeRevision"])
    return JSONResponse(result)


routes = [Route(f"/{kind}/active", active) for kind in icons]
